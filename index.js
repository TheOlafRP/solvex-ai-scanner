
require("dotenv").config();
const fs = require("fs");
const path = require("path");

const API = "https://api.dexscreener.com";
const GROQ_API = "https://api.groq.com/openai/v1/chat/completions";

// ==========================================
// SETTINGS
// ==========================================

const MIN_LIQUIDITY = 10000;
const MIN_VOLUME = 25000;
const SCAN_INTERVAL = 30000;

const STATE_FILE = path.join(__dirname, "scanner-state.json");

const MOMENTUM_MIN_GROWTH = 1.5;
const MOMENTUM_ALERT_COOLDOWN = 15 * 60 * 1000;
const MOMENTUM_MAX_AGE = 10 * 60 * 1000;

let analyzedTokens = new Set();
let notifiedTokens = new Set();
let momentumHistory = new Map();
let momentumAlerts = new Map();

let scanning = false;

// ==========================================
// PERSISTENT STATE
// ==========================================

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) {
      console.log("No previous scanner state found. Starting fresh.");
      return;
    }

    const saved = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));

    analyzedTokens = new Set(
      Array.isArray(saved.analyzedTokens)
        ? saved.analyzedTokens
        : []
    );

    // Old analyzed tokens are treated as already notified,
    // preventing a flood of old alerts after this update.
    notifiedTokens = new Set(
      Array.isArray(saved.notifiedTokens)
        ? saved.notifiedTokens
        : [...analyzedTokens]
    );

    momentumHistory = new Map(
      Array.isArray(saved.momentumHistory)
        ? saved.momentumHistory
        : []
    );

    momentumAlerts = new Map(
      Array.isArray(saved.momentumAlerts)
        ? saved.momentumAlerts
        : []
    );

    console.log("Previous scanner state loaded.");
    console.log("Previously analyzed tokens:", analyzedTokens.size);
    console.log("Previously notified tokens:", notifiedTokens.size);
    console.log("Momentum records:", momentumHistory.size);

  } catch (error) {
    console.error("Could not load scanner state:", error.message);
    console.log("Starting with empty state.");
  }
}

function saveState() {
  try {
    const state = {
      analyzedTokens: [...analyzedTokens].slice(-5000),
      notifiedTokens: [...notifiedTokens].slice(-10000),
      momentumHistory: [...momentumHistory.entries()],
      momentumAlerts: [...momentumAlerts.entries()],
      updatedAt: new Date().toISOString()
    };

    const temporaryFile = STATE_FILE + ".tmp";

    fs.writeFileSync(
      temporaryFile,
      JSON.stringify(state, null, 2),
      "utf8"
    );

    fs.renameSync(temporaryFile, STATE_FILE);

  } catch (error) {
    console.error("Could not save scanner state:", error.message);
  }
}

loadState();

// ==========================================
// TELEGRAM
// ==========================================

async function sendTelegram(message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    throw new Error("Missing Telegram configuration");
  }

  const response = await fetch(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: message
      })
    }
  );

  const data = await response.json();

  if (!response.ok || !data.ok) {
    throw new Error(data.description || "Telegram error");
  }
}

// ==========================================
// RUGCHECK
// ==========================================

async function getRugCheck(address) {
  const response = await fetch(
    `https://api.rugcheck.xyz/v1/tokens/${address}/report/summary`
  );

  if (!response.ok) {
    throw new Error(`RugCheck error: ${response.status}`);
  }

  const data = await response.json();

  if (!Array.isArray(data.risks)) {
    throw new Error("RugCheck returned invalid risks");
  }

  return {
    score: data.score_normalised ?? null,
    risks: data.risks.map(risk => ({
      name: risk.name,
      level: risk.level,
      description: risk.description || ""
    }))
  };
}

// ==========================================
// GROQ AI
// ==========================================

async function analyzeWithAI(token) {
  const apiKey = process.env.GROQ_API_KEY;

  if (!apiKey) {
    throw new Error("Missing GROQ_API_KEY");
  }

  const prompt = `
You are an experienced Solana memecoin analyst looking for early opportunities, not already pumped coins.

=== TOKEN DATA ===
Name: ${token.name}
Symbol: ${token.symbol}
Price: ${token.price}
Liquidity USD: ${token.liquidity}
Volume 24h USD: ${token.volume}
DEX: ${token.dex}
Pair age: ${token.ageMinutes ?? "Unavailable"} minutes

=== SHORT-TERM ACTIVITY ===
Volume 5m: ${token.volumeM5}
Volume 1h: ${token.volumeH1}
Price change 5m: ${token.priceChangeM5}%
Price change 1h: ${token.priceChangeH1}%
Price change 6h: ${token.priceChangeH6}%
Price change 24h: ${token.priceChangeH24}%
Buys 5m: ${token.buysM5}
Sells 5m: ${token.sellsM5}
Buy pressure 5m: ${token.buyPressureM5 === null ? "Unavailable" : token.buyPressureM5.toFixed(1) + "%"}
Volume acceleration: ${token.volumePaceRatio === null ? "Unavailable" : token.volumePaceRatio.toFixed(2) + "x"}

=== SECURITY (RugCheck) ===
Score: ${token.rugCheck.score}
Risks: ${JSON.stringify(token.rugCheck.risks)}

=== EVALUATION RULES ===
1. Look for early momentum, not coins that have already pumped hard.
2. Missing data must NOT increase the score.
3. Buy pressure alone does not mean the price will rise.
4. Volume acceleration can be wash trading or a short pump.
5. Sharp price increases can be a warning.
6. Price rising without supporting volume is suspicious.
7. Very young tokens are extremely risky.
8. Low liquidity + high volume means manipulation risk.
9. Any RugCheck risk of level danger or warn lowers the score and raises risk.
10. Never guarantee future price growth.
11. Use INTERESTING only for a solid combination of activity, liquidity, security and reasonable age.

=== OUTPUT ===
Return ONLY valid JSON:

{
  "score": 5,
  "risk": "medium",
  "verdict": "NOT INTERESTING",
  "reasons": ["concrete reason 1", "concrete reason 2"],
  "warnings": ["concrete risk 1", "concrete risk 2"]
}

Score: 1-3 weak/risky, 4-6 average, 7-8 interesting, 9-10 very strong.
`;

  const response = await fetch(GROQ_API, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: "openai/gpt-oss-120b",
      messages: [
        { role: "user", content: prompt }
      ],
      temperature: 0.2
    })
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      data.error?.message || `Groq error: ${response.status}`
    );
  }

  const content = data.choices?.[0]?.message?.content;

  if (!content) {
    throw new Error("AI returned no response");
  }

  const cleaned = content
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();

  const result = JSON.parse(cleaned);

  if (
    typeof result.score !== "number" ||
    result.score < 1 ||
    result.score > 10 ||
    !["low", "medium", "high"].includes(result.risk) ||
    !["INTERESTING", "NOT INTERESTING"].includes(result.verdict) ||
    !Array.isArray(result.reasons) ||
    !Array.isArray(result.warnings)
  ) {
    throw new Error("AI returned an invalid evaluation");
  }

  return result;
}

// ==========================================
// NEW TOKEN TELEGRAM ALERT
// ==========================================

async function notifyNewToken(data) {
  if (notifiedTokens.has(data.address)) {
    return;
  }

  const message =
    `🆕 NEW SOLANA TOKEN FOUND\n\n` +
    `Coin: ${data.name} (${data.symbol})\n` +
    `Price: $${data.price}\n` +
    `Liquidity: $${data.liquidity.toFixed(2)}\n` +
    `24h Volume: $${data.volume.toFixed(2)}\n` +
    `5m Volume: $${data.volumeM5.toFixed(2)}\n` +
    `DEX: ${data.dex}\n` +
    `Pair Age: ${data.ageMinutes ?? "Unknown"} minutes\n\n` +
    `Address:\n${data.address}\n\n` +
    `DexScreener: ${data.url}\n\n` +
    `⏳ Checking filters and security...\n` +
    `⚠️ New token notification only. Not a buy signal.`;

  await sendTelegram(message);

  // Mark only after Telegram confirms successful delivery.
  notifiedTokens.add(data.address);
  saveState();

  console.log("New token notification sent to Telegram!");
}

// ==========================================
// EARLY MOMENTUM TRACKER
// ==========================================

async function checkMomentum(data) {
  const previous = momentumHistory.get(data.address);
  const now = Date.now();

  const current = {
    volumeM5: data.volumeM5,
    buysM5: data.buysM5,
    timestamp: now
  };

  momentumHistory.set(data.address, current);
  saveState();

  if (!previous || previous.volumeM5 <= 0) {
    return;
  }

  if (now - previous.timestamp > MOMENTUM_MAX_AGE) {
    return;
  }

  const growth = current.volumeM5 / previous.volumeM5;
  const lastAlert = momentumAlerts.get(data.address) || 0;

  const cooldownFinished =
    now - lastAlert >= MOMENTUM_ALERT_COOLDOWN;

  const momentumDetected =
    growth >= MOMENTUM_MIN_GROWTH &&
    current.buysM5 > previous.buysM5 &&
    data.priceChangeM5 > 0 &&
    cooldownFinished;

  console.log("Momentum growth:", growth.toFixed(2) + "x");

  if (!momentumDetected) {
    return;
  }

  const message =
    `🚀 EARLY MOMENTUM ALERT\n\n` +
    `Coin: ${data.name} (${data.symbol})\n` +
    `5m Volume: $${current.volumeM5.toFixed(2)}\n` +
    `Previous 5m Volume: $${previous.volumeM5.toFixed(2)}\n` +
    `Volume Growth: ${growth.toFixed(2)}x\n` +
    `Buys: ${current.buysM5}\n` +
    `Previous Buys: ${previous.buysM5}\n` +
    `5m Price Change: ${data.priceChangeM5}%\n\n` +
    `Address:\n${data.address}\n\n` +
    `DexScreener: ${data.url}\n\n` +
    `⚠️ Activity alert only. Not a buy signal.`;

  await sendTelegram(message);

  momentumAlerts.set(data.address, now);
  saveState();

  console.log("Early Momentum alert sent to Telegram!");
}

// ==========================================
// MAIN SCANNER
// ==========================================

async function scanSolana() {
  if (scanning) return;

  scanning = true;

  try {
    console.log("\nSearching for Solana tokens...");

    const response = await fetch(
      `${API}/token-profiles/latest/v1`
    );

    if (!response.ok) {
      throw new Error(`DexScreener error: ${response.status}`);
    }

    const profiles = await response.json();

    const tokens = profiles
      .filter(token =>
        token.chainId === "solana" &&
        token.tokenAddress
      )
      .slice(0, 10);

    if (tokens.length === 0) {
      console.log("No tokens found.");
      return;
    }

    const addresses = [
      ...new Set(tokens.map(token => token.tokenAddress))
    ];

    const detailsResponse = await fetch(
      `${API}/tokens/v1/solana/${addresses.join(",")}`
    );

    if (!detailsResponse.ok) {
      throw new Error(`Token data error: ${detailsResponse.status}`);
    }

    const pairs = await detailsResponse.json();
    const processedThisScan = new Set();

    for (const pair of pairs) {
      const address = pair.baseToken?.address;

      if (!address || processedThisScan.has(address)) {
        continue;
      }

      processedThisScan.add(address);

      const name = pair.baseToken?.name || "Unknown";
      const symbol = pair.baseToken?.symbol || "N/A";
      const price = pair.priceUsd || "N/A";
      const liquidity = Number(pair.liquidity?.usd || 0);
      const volume = Number(pair.volume?.h24 || 0);
      const url = pair.url || "N/A";
      const dex = pair.dexId || "Unknown";

      const priceChangeM5 = Number(pair.priceChange?.m5 || 0);
      const priceChangeH1 = Number(pair.priceChange?.h1 || 0);
      const priceChangeH6 = Number(pair.priceChange?.h6 || 0);
      const priceChangeH24 = Number(pair.priceChange?.h24 || 0);

      const volumeM5 = Number(pair.volume?.m5 || 0);
      const volumeH1 = Number(pair.volume?.h1 || 0);

      const buysM5 = Number(pair.txns?.m5?.buys || 0);
      const sellsM5 = Number(pair.txns?.m5?.sells || 0);

      const totalTradesM5 = buysM5 + sellsM5;

      const buyPressureM5 = totalTradesM5 > 0
        ? (buysM5 / totalTradesM5) * 100
        : null;

      const previousAverageM5 = volumeH1 > volumeM5
        ? (volumeH1 - volumeM5) / 11
        : 0;

      const volumePaceRatio = previousAverageM5 > 0
        ? volumeM5 / previousAverageM5
        : null;

      const createdAt = Number(pair.pairCreatedAt || 0);

      const ageMinutes = createdAt
        ? Math.max(0, Math.round(
            (Date.now() - createdAt) / 60000
          ))
        : null;

      console.log("--------------------------------");
      console.log(`Candidate: ${name} (${symbol})`);
      console.log("Liquidity:", liquidity);
      console.log("24h volume:", volume);
      console.log("5m volume:", volumeM5);
      console.log("5m price change:", priceChangeM5 + "%");
      console.log("1h price change:", priceChangeH1 + "%");
      console.log("6h price change:", priceChangeH6 + "%");
      console.log("24h price change:", priceChangeH24 + "%");
      console.log("1h volume:", volumeH1);
      console.log("Buys:", buysM5);
      console.log("Sells:", sellsM5);
      console.log("Buy pressure:", buyPressureM5);
      console.log("Volume acceleration:", volumePaceRatio);

      // ======================================
      // 1. NOTIFY EVERY NEW TOKEN FOUND
      // ======================================

      try {
        await notifyNewToken({
          address,
          name,
          symbol,
          price,
          liquidity,
          volume,
          volumeM5,
          dex,
          ageMinutes,
          url
        });
      } catch (error) {
        console.log("New token Telegram error:", error.message);
      }

      // ======================================
      // 2. MOMENTUM TRACKING
      // ======================================

      try {
        await checkMomentum({
          address,
          name,
          symbol,
          url,
          volumeM5,
          buysM5,
          priceChangeM5
        });
      } catch (error) {
        console.log("Momentum Telegram error:", error.message);
      }

      // ======================================
      // 3. BASIC FILTER
      // ======================================

      if (
        liquidity < MIN_LIQUIDITY ||
        volume < MIN_VOLUME
      ) {
        console.log("Coin did not pass minimum liquidity/volume filter.");
        continue;
      }

      console.log("Coin passed basic liquidity and volume filters.");

      if (analyzedTokens.has(address)) {
        console.log("Already analyzed. Continuing momentum tracking.");
        continue;
      }

      // ======================================
      // 4. RUGCHECK
      // ======================================

      let rugCheck;

      try {
        rugCheck = await getRugCheck(address);

        console.log("RugCheck score:", rugCheck.score);
        console.log("RugCheck risks:", rugCheck.risks);

      } catch (error) {
        console.log("RugCheck unavailable:", error.message);
        console.log("Skipping AI analysis.");
        continue;
      }

      const seriousRisks = rugCheck.risks.filter(risk =>
        ["danger", "warn"].includes(
          String(risk.level).toLowerCase()
        )
      );

      if (seriousRisks.length > 0) {
        const blockedMessage =
          `⚠️ TOKEN BLOCKED BY RUGCHECK\n\n` +
          `Coin: ${name} (${symbol})\n` +
          `Price: $${price}\n` +
          `Liquidity: $${liquidity.toFixed(2)}\n` +
          `24h Volume: $${volume.toFixed(2)}\n` +
          `RugCheck Score: ${rugCheck.score}\n\n` +
          `Risks:\n` +
          `${seriousRisks.map(r =>
            "• " + r.name + " (" + r.level + "): " + r.description
          ).join("\n")}\n\n` +
          `Address:\n${address}\n\n` +
          `DexScreener: ${url}\n\n` +
          `Token skipped. AI analysis was not performed.`;

        try {
          await sendTelegram(blockedMessage);
          console.log("RugCheck alert sent to Telegram!");
        } catch (error) {
          console.log("Telegram error:", error.message);
        }

        analyzedTokens.add(address);
        saveState();
        continue;
      }

      // ======================================
      // 5. AI ANALYSIS
      // ======================================

      const token = {
        name,
        symbol,
        price,
        liquidity,
        volume,
        dex,
        ageMinutes,
        volumeM5,
        volumeH1,
        priceChangeM5,
        priceChangeH1,
        priceChangeH6,
        priceChangeH24,
        buysM5,
        sellsM5,
        buyPressureM5,
        volumePaceRatio,
        rugCheck
      };

      try {
        console.log("Starting AI analysis...");

        const analysis = await analyzeWithAI(token);

        analyzedTokens.add(address);
        saveState();

        const isEarlyGem =
          liquidity >= 15000 &&
          volume >= 30000 &&
          ageMinutes !== null &&
          ageMinutes >= 30 &&
          ageMinutes <= 1440 &&
          buyPressureM5 !== null &&
          buyPressureM5 >= 55 &&
          volumePaceRatio !== null &&
          volumePaceRatio >= 1.2 &&
          priceChangeM5 >= -10 &&
          priceChangeM5 <= 50 &&
          analysis.score >= 6 &&
          analysis.risk !== "high" &&
          analysis.verdict === "INTERESTING";

        console.log("AI Score:", analysis.score);
        console.log("AI Risk:", analysis.risk);
        console.log("AI Verdict:", analysis.verdict);
        console.log("Early Gem:", isEarlyGem);

        const telegramReport =
          `🔍 ANALYZED SOLANA TOKEN\n\n` +
          `Coin: ${name} (${symbol})\n` +
          `AI Score: ${analysis.score}/10\n` +
          `AI Risk: ${analysis.risk}\n` +
          `AI Verdict: ${analysis.verdict}\n\n` +
          `Price: $${price}\n` +
          `Price 5m: ${priceChangeM5}%\n` +
          `Price 1h: ${priceChangeH1}%\n` +
          `Price 6h: ${priceChangeH6}%\n` +
          `Price 24h: ${priceChangeH24}%\n\n` +
          `Liquidity: $${liquidity.toFixed(2)}\n` +
          `24h Volume: $${volume.toFixed(2)}\n` +
          `5m Volume: $${volumeM5.toFixed(2)}\n` +
          `5m Buys: ${buysM5}\n` +
          `5m Sells: ${sellsM5}\n` +
          `RugCheck Score: ${rugCheck.score}\n\n` +
          `Reasons:\n` +
          `${analysis.reasons.map(x => "• " + x).join("\n")}\n\n` +
          `Warnings:\n` +
          `${analysis.warnings.map(x => "⚠️ " + x).join("\n") || "None reported"}\n\n` +
          `Address:\n${address}\n\n` +
          `DexScreener: ${url}\n\n` +
          `⚠️ AI evaluation is not a buy signal.`;

        await sendTelegram(telegramReport);
        console.log("AI report sent to Telegram!");

        // ==================================
        // 6. AI CANDIDATE ALERT
        // ==================================

        if (
          analysis.score >= 7 &&
          analysis.risk !== "high" &&
          analysis.verdict === "INTERESTING"
        ) {
          const message =
            `⭐ SOLVEX AI CANDIDATE\n\n` +
            `Coin: ${name} (${symbol})\n` +
            `AI Score: ${analysis.score}/10\n` +
            `AI Risk: ${analysis.risk}\n` +
            `Price: $${price}\n` +
            `Liquidity: $${liquidity.toFixed(2)}\n` +
            `24h Volume: $${volume.toFixed(2)}\n` +
            `Pair Age: ${ageMinutes ?? "unknown"} min.\n` +
            `RugCheck Score: ${rugCheck.score}\n\n` +
            `Reasons:\n` +
            `${analysis.reasons.map(x => "• " + x).join("\n")}\n\n` +
            `Warnings:\n` +
            `${analysis.warnings.map(x => "⚠️ " + x).join("\n") || "None reported"}\n\n` +
            `Address:\n${address}\n\n` +
            `DexScreener: ${url}\n\n` +
            `⚠️ AI evaluation is not a buy signal. RugCheck does not guarantee token safety.`;

          await sendTelegram(message);
          console.log("Candidate alert sent to Telegram!");

        } else {
          console.log("Coin did not pass the AI filter.");
        }

        // ==================================
        // 7. EARLY GEM ALERT
        // ==================================

        if (isEarlyGem) {
          const earlyGemMessage =
            `💎 EARLY GEM ALERT\n\n` +
            `Coin: ${name} (${symbol})\n` +
            `AI Score: ${analysis.score}/10\n` +
            `AI Risk: ${analysis.risk}\n` +
            `Price: $${price}\n` +
            `Liquidity: $${liquidity.toFixed(2)}\n` +
            `24h Volume: $${volume.toFixed(2)}\n` +
            `Pair Age: ${ageMinutes} min.\n` +
            `Buy Pressure: ${buyPressureM5.toFixed(1)}%\n` +
            `Volume Acceleration: ${volumePaceRatio.toFixed(2)}x\n` +
            `5m Price Change: ${priceChangeM5}%\n` +
            `RugCheck Score: ${rugCheck.score}\n\n` +
            `Address:\n${address}\n\n` +
            `DexScreener: ${url}\n\n` +
            `⚠️ Early-stage screening alert only. Not a buy signal.`;

          await sendTelegram(earlyGemMessage);
          console.log("Early Gem alert sent to Telegram!");
        }

      } catch (error) {
        console.log("AI or Telegram error:", error.message);
      }
    }

    console.log("\nScanning completed.");

  } catch (error) {
    console.error("Error:", error.message);

  } finally {
    scanning = false;
    saveState();
  }
}

// ==========================================
// START
// ==========================================

console.log("SOLVEX AI SCANNER STARTED");
console.log("Groq AI enabled.");
console.log("RugCheck enabled.");
console.log("Telegram notifications enabled.");
console.log("New Token Alerts enabled.");
console.log("Early Gem Detector enabled.");
console.log("Early Momentum Tracker enabled.");
console.log("Persistent scanner state enabled.");

console.log(`Minimum liquidity: $${MIN_LIQUIDITY}`);
console.log(`Minimum 24h volume: $${MIN_VOLUME}`);

if (process.env.GITHUB_ACTIONS === "true") {
  console.log("Running one-time GitHub Actions scan...");

  scanSolana()
    .then(() => {
      saveState();
      console.log("GitHub Actions scan finished.");
      process.exit(0);
    })
    .catch(error => {
      console.error("GitHub Actions failed:", error);
      process.exit(1);
    });

} else {
  console.log(`Interval: ${SCAN_INTERVAL / 1000} seconds`);

  scanSolana();
  setInterval(scanSolana, SCAN_INTERVAL);
}
