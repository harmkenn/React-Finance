import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import * as cheerio from 'cheerio';

const app = express();
const port = Number(process.env.PORT || 3001);
const appDirectory = path.dirname(fileURLToPath(import.meta.url));
const distDirectory = path.join(appDirectory, 'dist');
const indexHtmlPath = path.join(distDirectory, 'index.html');

const MAX_CACHE_ENTRIES = 200;
const cache = new Map();

const YAHOO_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

let yahooSession = null;

const MARKET_PAGES = {
  premarket: {
    name: 'Premarket Movers',
    url: 'https://stockanalysis.com/markets/premarket/',
  },
  'open-market': {
    name: 'Top Daily Gainers',
    url: 'https://stockanalysis.com/markets/gainers/',
  },
};

const VALID_RANGES = new Set([
  '1d',
  '5d',
  '10d',
  '1mo',
  '3mo',
  '6mo',
  '1y',
  '2y',
  '5y',
  '10y',
  'ytd',
  'max',
]);

const VALID_INTERVALS = new Set([
  '1m',
  '2m',
  '5m',
  '15m',
  '30m',
  '60m',
  '90m',
  '1h',
  '1d',
  '5d',
  '1wk',
  '1mo',
  '3mo',
]);

const FINANCIAL_METRICS = [
  'TotalAssets',
  'TotalLiabilitiesNetMinorityInterest',
  'CurrentAssets',
  'CurrentLiabilities',
  'CashAndCashEquivalents',
  'RetainedEarnings',
  'LongTermDebt',
  'ShareIssued',
  'EBIT',
  'TotalRevenue',
  'NetIncome',
  'FreeCashFlow',
  'OperatingCashFlow',
  'CapitalExpenditure',
];

const EASTERN_DATE_KEY_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function pruneCache() {
  const now = Date.now();
  for (const [key, entry] of cache.entries()) {
    if (now >= entry.expiresAt) {
      cache.delete(key);
    }
  }
  while (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

async function cached(key, loader, ttlMs = 30_000) {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now < hit.expiresAt) {
    return hit.value;
  }

  const value = await loader();
  if (cache.size >= MAX_CACHE_ENTRIES) {
    pruneCache();
  }
  cache.set(key, { expiresAt: now + ttlMs, value });
  return value;
}

function toNumber(value, fallback = 0) {
  const raw = value && typeof value === 'object' && 'raw' in value ? value.raw : value;
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}

function parsePrice(raw = '') {
  return Number(String(raw).replace(/[$,]/g, ''));
}

function parseVolume(raw = '') {
  const text = String(raw).trim();
  const numeric = Number(text.replace(/[$,]/g, '').replace(/[KMB]$/i, ''));
  if (!Number.isFinite(numeric)) return NaN;
  if (/B$/i.test(text)) return numeric * 1e9;
  if (/M$/i.test(text)) return numeric * 1e6;
  if (/K$/i.test(text)) return numeric * 1e3;
  return numeric;
}

async function getYahooSession(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && yahooSession && now < yahooSession.expiresAt) {
    return yahooSession;
  }

  const cookieResponse = await fetch('https://fc.yahoo.com', {
    headers: { 'user-agent': YAHOO_USER_AGENT },
    redirect: 'manual',
  });

  const rawCookies = cookieResponse.headers.getSetCookie
    ? cookieResponse.headers.getSetCookie()
    : [cookieResponse.headers.get('set-cookie')].filter(Boolean);
  const cookie = rawCookies.map(item => item.split(';')[0]).join('; ');

  const crumbResponse = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', {
    headers: { 'user-agent': YAHOO_USER_AGENT, cookie },
  });
  if (!crumbResponse.ok) {
    throw new Error(`Yahoo crumb request returned ${crumbResponse.status}`);
  }

  const crumb = (await crumbResponse.text()).trim();
  yahooSession = { cookie, crumb, expiresAt: now + 25 * 60_000 };
  return yahooSession;
}

async function fetchYahooAuthedJson(buildUrl) {
  let session = await getYahooSession(false);
  let response = await fetch(buildUrl(session.crumb), {
    headers: { 'user-agent': YAHOO_USER_AGENT, cookie: session.cookie },
  });

  if (response.status === 401 || response.status === 403) {
    session = await getYahooSession(true);
    response = await fetch(buildUrl(session.crumb), {
      headers: { 'user-agent': YAHOO_USER_AGENT, cookie: session.cookie },
    });
  }

  if (!response.ok) {
    throw new Error(`Yahoo Finance returned ${response.status}`);
  }
  return response.json();
}

const inFlightMarkets = new Map();

async function scrapeMarketMovers(url) {
  const sourceUrl = new URL(url);
  sourceUrl.searchParams.set('_nocache', String(Date.now()));

  const response = await fetch(sourceUrl, {
    signal: AbortSignal.timeout(8_000),
    headers: {
      'user-agent': YAHOO_USER_AGENT,
      'cache-control': 'no-cache, no-store, must-revalidate',
      pragma: 'no-cache',
      expires: '0',
    },
  });

  if (!response.ok) {
    throw new Error(`StockAnalysis returned ${response.status}`);
  }

  const $ = cheerio.load(await response.text());
  const table = $('table').first();

  const headings = table
    .find('thead th')
    .map((_, el) => $(el).text().trim())
    .get();

  if (!headings.length) {
    table
      .find('tr')
      .first()
      .find('th,td')
      .each((_, el) => headings.push($(el).text().trim()));
  }

  const rows = [];
  table.find('tbody tr').each((_, tr) => {
    const row = {};
    $(tr)
      .find('td')
      .each((index, cell) => {
        const heading = headings[index] || `Column ${index + 1}`;
        row[heading] = $(cell).text().trim();
      });
    if (Object.keys(row).length) {
      rows.push(row);
    }
  });

  return rows
    .filter(row => {
      const entries = Object.entries(row);
      const priceEntry = entries.find(([key]) => /price/i.test(key));
      const volumeEntry = entries.find(([key]) => /vol/i.test(key));

      const price = parsePrice(priceEntry?.[1]);
      const volume = parseVolume(volumeEntry?.[1]);

      const meetsPrice = !price || price >= 0.6;
      const meetsVolume = !volume || volume >= 1000;
      return meetsPrice && meetsVolume;
    })
    .slice(0, 10);
}

async function fetchYahooHistory(symbol, range, interval) {
  const url = new URL(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`,
  );
  url.searchParams.set('range', range);
  url.searchParams.set('interval', interval);
  url.searchParams.set('includePrePost', 'true');
  url.searchParams.set('events', 'div');

  const response = await fetch(url, {
    headers: { 'user-agent': YAHOO_USER_AGENT },
  });

  if (!response.ok) {
    throw new Error(`Yahoo Finance returned ${response.status}`);
  }

  const json = await response.json();
  const result = json.chart?.result?.[0];
  if (!result) {
    throw new Error(json.chart?.error?.description || 'No history was returned.');
  }

  const quote = result.indicators?.quote?.[0] || {};
  const adjustedClose = result.indicators?.adjclose?.[0]?.adjclose || [];
  const timestamps = result.timestamp || [];
  const dividendEvents = result.events?.dividends || {};
  const dividends = timestamps.map(ts => dividendEvents[ts]?.amount || 0);

  return {
    symbol,
    currency: result.meta?.currency,
    previousClose: toNumber(result.meta?.chartPreviousClose, NaN),
    timestamps,
    dates: timestamps.map(ts => new Date(ts * 1000).toISOString()),
    open: quote.open || [],
    high: quote.high || [],
    low: quote.low || [],
    close: quote.close || [],
    volume: quote.volume || [],
    dividends,
    adjustedClose,
  };
}

async function fetchYahooQuoteInfo(symbol) {
  try {
    const json = await fetchYahooAuthedJson(
      crumb =>
        `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=price,summaryDetail,defaultKeyStatistics&crumb=${encodeURIComponent(crumb)}`,
    );
    const result = json.quoteSummary?.result?.[0] || {};
    return {
      marketCap: toNumber(result.price?.marketCap, 0),
      previousClose: toNumber(
        result.summaryDetail?.previousClose ?? result.price?.regularMarketPreviousClose,
        NaN,
      ),
      averageVolume10days: toNumber(
        result.summaryDetail?.averageVolume10days ?? result.summaryDetail?.averageDailyVolume10Day,
        NaN,
      ),
      floatShares: toNumber(result.defaultKeyStatistics?.floatShares, 0),
      shortPercentOfFloat: toNumber(result.defaultKeyStatistics?.shortPercentOfFloat, 0),
      sharesOutstanding: toNumber(result.defaultKeyStatistics?.sharesOutstanding, 0),
    };
  } catch {
    return {
      marketCap: 0,
      previousClose: NaN,
      averageVolume10days: NaN,
      floatShares: 0,
      shortPercentOfFloat: 0,
      sharesOutstanding: 0,
    };
  }
}

async function fetchYahooFinancials(symbol) {
  try {
    const now = Math.floor(Date.now() / 1000);
    const period1 = now - 3 * 365 * 86400;
    const types = [
      ...FINANCIAL_METRICS.map(name => `quarterly${name}`),
      ...FINANCIAL_METRICS.map(name => `annual${name}`),
    ];

    const json = await fetchYahooAuthedJson(
      () =>
        `https://query2.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symbol)}?type=${types.join(',')}&period1=${period1}&period2=${now}`,
    );

    const seriesMap = {};
    for (const item of json.timeseries?.result || []) {
      const key = item.meta?.type?.[0];
      if (!key) continue;
      const points = (item[key] || [])
        .map(entry => ({
          asOfDate: entry.asOfDate,
          value: toNumber(entry.reportedValue, NaN),
        }))
        .filter(entry => Number.isFinite(entry.value));
      if (points.length) {
        seriesMap[key] = points;
      }
    }
    return seriesMap;
  } catch {
    return {};
  }
}

function getSeriesValue(seriesMap, prefix, metric, offsetFromEnd = 0) {
  const arr = seriesMap[`${prefix}${metric}`];
  if (!arr || arr.length <= offsetFromEnd) return NaN;
  return arr[arr.length - 1 - offsetFromEnd].value;
}

function getOldestSeriesValue(seriesMap, prefix, metric) {
  const arr = seriesMap[`${prefix}${metric}`];
  if (!arr || !arr.length) return NaN;
  return arr[0].value;
}

function computeShortMetrics(seriesMap, info) {
  const metrics = {
    z_score: null,
    f_score: null,
    cash_runway_months: null,
    cash_burn_monthly: null,
    ctb_estimated: null,
    share_growth_yoy: null,
  };

  const hasQuarterly =
    Number.isFinite(getSeriesValue(seriesMap, 'quarterly', 'TotalAssets', 0)) &&
    Number.isFinite(getSeriesValue(seriesMap, 'quarterly', 'TotalRevenue', 0));
  const prefix = hasQuarterly ? 'quarterly' : 'annual';

  const assets = getSeriesValue(seriesMap, prefix, 'TotalAssets', 0);
  const liabilities = getSeriesValue(
    seriesMap,
    prefix,
    'TotalLiabilitiesNetMinorityInterest',
    0,
  );
  const currentAssets = getSeriesValue(seriesMap, prefix, 'CurrentAssets', 0);
  const currentLiabilities = getSeriesValue(seriesMap, prefix, 'CurrentLiabilities', 0);
  const cash = getSeriesValue(seriesMap, prefix, 'CashAndCashEquivalents', 0);
  const retainedEarnings = toNumber(getSeriesValue(seriesMap, prefix, 'RetainedEarnings', 0), 0);
  const ebit = toNumber(getSeriesValue(seriesMap, prefix, 'EBIT', 0), 0);
  const revenue = getSeriesValue(seriesMap, prefix, 'TotalRevenue', 0);
  const netIncome = toNumber(getSeriesValue(seriesMap, prefix, 'NetIncome', 0), 0);
  const marketCap = toNumber(info.marketCap, 0);

  if (
    [assets, liabilities, currentAssets, currentLiabilities, revenue].every(
      value => Number.isFinite(value) && value > 0,
    )
  ) {
    metrics.z_score =
      1.2 * ((currentAssets - currentLiabilities) / assets) +
      1.4 * (retainedEarnings / assets) +
      3.3 * (ebit / assets) +
      0.6 * (marketCap / liabilities) +
      0.999 * (revenue / assets);
  }

  if (Number.isFinite(cash)) {
    let freeCashFlow = getSeriesValue(seriesMap, prefix, 'FreeCashFlow', 0);
    if (!Number.isFinite(freeCashFlow)) {
      const operatingCashFlow = getSeriesValue(seriesMap, prefix, 'OperatingCashFlow', 0);
      const capitalExpenditure = getSeriesValue(seriesMap, prefix, 'CapitalExpenditure', 0);
      if (Number.isFinite(operatingCashFlow)) {
        freeCashFlow =
          operatingCashFlow + (Number.isFinite(capitalExpenditure) ? capitalExpenditure : 0);
      }
    }

    if (Number.isFinite(freeCashFlow)) {
      const periodMonths = prefix === 'quarterly' ? 3 : 12;
      const monthlyBurn = freeCashFlow < 0 ? Math.abs(freeCashFlow) / periodMonths : 0.0;
      metrics.cash_burn_monthly = monthlyBurn;
      metrics.cash_runway_months = monthlyBurn ? cash / monthlyBurn : 999.0;
    }
  }

  const prevAssets = getSeriesValue(seriesMap, prefix, 'TotalAssets', 1);
  const prevIncome = getSeriesValue(seriesMap, prefix, 'NetIncome', 1);
  if (Number.isFinite(assets) && Number.isFinite(prevAssets)) {
    let score = 0;
    const currentRoa = assets ? netIncome / assets : 0;
    if (currentRoa > 0) score += 1;

    const operatingCashFlow = getSeriesValue(seriesMap, prefix, 'OperatingCashFlow', 0);
    if (Number.isFinite(operatingCashFlow)) {
      if (operatingCashFlow > 0) score += 1;
      if (operatingCashFlow > netIncome) score += 1;
    }

    if (prevAssets && Number.isFinite(prevIncome) && currentRoa > prevIncome / prevAssets) {
      score += 1;
    }

    const currentDebt = toNumber(getSeriesValue(seriesMap, prefix, 'LongTermDebt', 0), 0);
    const prevDebt = toNumber(getSeriesValue(seriesMap, prefix, 'LongTermDebt', 1), 0);
    if (prevAssets && assets && currentDebt / assets < prevDebt / prevAssets) {
      score += 1;
    }

    const prevCurrentAssets = getSeriesValue(seriesMap, prefix, 'CurrentAssets', 1);
    const prevCurrentLiabilities = getSeriesValue(seriesMap, prefix, 'CurrentLiabilities', 1);
    if (
      currentLiabilities &&
      Number.isFinite(prevCurrentAssets) &&
      Number.isFinite(prevCurrentLiabilities) &&
      prevCurrentLiabilities &&
      currentAssets / currentLiabilities > prevCurrentAssets / prevCurrentLiabilities
    ) {
      score += 1;
    }

    metrics.f_score = score;
  }

  const shares = toNumber(info.sharesOutstanding, 0);
  const prevShares = toNumber(getOldestSeriesValue(seriesMap, prefix, 'ShareIssued'), 0);
  if (shares && prevShares) {
    metrics.share_growth_yoy = ((shares - prevShares) / prevShares) * 100;
  }

  const floatShares = toNumber(info.floatShares, 0);
  const shortRatio = toNumber(info.shortPercentOfFloat, 0);
  metrics.ctb_estimated =
    floatShares > 0 && floatShares < 5_000_000
      ? 85.0
      : floatShares < 15_000_000 && shortRatio > 0.15
        ? 45.0
        : floatShares > 50_000_000
          ? 1.5
          : 12.0;

  return metrics;
}

function estimateBorrowStatus(data) {
  const { ctb_estimated: ctb, float_shares: floatShares, short_pct_float: shortInterest, gain_24h: gain } = data;
  if (ctb && ctb > 50) {
    return {
      status: 'Extremely Hard to Borrow',
      reason: `Estimated CTB is high (${ctb.toFixed(1)}% APY).`,
    };
  }
  if (floatShares > 0 && floatShares < 10_000_000 && gain > 0.4) {
    return {
      status: 'Hard to Borrow Likely',
      reason: 'Micro-cap float with a large intraday spike.',
    };
  }
  if (shortInterest > 0.2) {
    return {
      status: 'Hard to Borrow Likely',
      reason: 'High short interest relative to float.',
    };
  }
  if (floatShares >= 50_000_000) {
    return {
      status: 'Easy to Borrow Likely',
      reason: 'Large float and lower borrow pressure.',
    };
  }
  return {
    status: 'Check Broker Inventory',
    reason: 'Verify current inventory with your broker.',
  };
}

function calculateShortScore(data) {
  let score = 0;
  const boosters = [];
  const penalties = [];

  if (data.gain_24h >= 1.5) {
    score += 35;
    boosters.push({ points: 35, description: 'Price gain is at least 150%.' });
  } else if (data.gain_24h >= 1) {
    score += 25;
    boosters.push({ points: 25, description: 'Price gain is at least 100%.' });
  } else if (data.gain_24h >= 0.5) {
    score += 10;
    boosters.push({ points: 10, description: 'Price gain is at least 50%.' });
  } else {
    score -= 20;
    penalties.push({ points: -20, description: 'Price gain is below 50%.' });
  }

  if (data.rvol >= 15) {
    score += 20;
    boosters.push({ points: 20, description: 'Relative volume is at least 15x.' });
  } else if (data.rvol >= 5) {
    score += 10;
    boosters.push({ points: 10, description: 'Relative volume is at least 5x.' });
  }

  const vwapDiff = data.vwap ? ((data.price - data.vwap) / data.vwap) * 100 : 0;
  if (vwapDiff >= 15) {
    score += 25;
    boosters.push({ points: 25, description: 'Price is at least 15% above VWAP.' });
  } else if (data.price > data.vwap) {
    score += 15;
    boosters.push({ points: 15, description: 'Price is above VWAP.' });
  } else {
    score -= 15;
    penalties.push({ points: -15, description: 'Price is at or below VWAP.' });
  }

  if (data.float_shares > 0 && data.float_shares <= 10_000_000) {
    score += 10;
    boosters.push({ points: 10, description: 'Float is 10 million shares or less.' });
  }
  if (data.z_score !== null && data.z_score < 1.8) {
    score += 10;
    boosters.push({ points: 10, description: 'Altman Z-Score is below 1.8.' });
  }
  if (data.cash_runway_months !== null && data.cash_runway_months < 6) {
    score += 10;
    boosters.push({ points: 10, description: 'Cash runway is below six months.' });
  }
  if (data.f_score !== null && data.f_score <= 2) {
    score += 10;
    boosters.push({ points: 10, description: 'Piotroski F-Score is 2 or lower.' });
  }
  if (data.drop_from_high <= 0.05) {
    score -= 30;
    penalties.push({ points: -30, description: 'Price is still within 5% of the day high.' });
  }
  if (data.ctb_estimated && data.ctb_estimated > 50) {
    score -= 15;
    penalties.push({ points: -15, description: 'Estimated borrow cost is above 50% APY.' });
  }

  const finalScore = Math.max(0, Math.min(100, score));
  const status =
    finalScore >= 75 && data.price > data.vwap
      ? 'TRIGGER'
      : finalScore >= 55
        ? 'ARMED'
        : 'CANDIDATE';

  const message =
    status === 'TRIGGER'
      ? 'Extended above VWAP. Review the fade location and borrow risk.'
      : status === 'ARMED'
        ? 'Monitor price action and confirmation above VWAP.'
        : 'Lacks a strong extension or has already broken down.';

  return {
    score: finalScore,
    status,
    vwap_diff: vwapDiff,
    boosters,
    penalties,
    message,
  };
}

function buildRowsFromHistory(history) {
  return (history?.close || [])
    .map((close, index) => ({
      date: history.dates[index],
      open: history.open[index],
      high: history.high[index],
      low: history.low[index],
      close,
      volume: history.volume[index] || 0,
    }))
    .filter(row => Number.isFinite(row.close));
}

async function fetchInspectorAnalysis(symbol) {
  let history;
  try {
    history = await fetchYahooHistory(symbol, '5d', '1m');
  } catch {
    history = null;
  }

  let rows = buildRowsFromHistory(history);
  if (!rows.length) {
    try {
      history = await fetchYahooHistory(symbol, '5d', '5m');
      rows = buildRowsFromHistory(history);
    } catch {
      rows = [];
    }
  }
  if (!rows.length) {
    history = await fetchYahooHistory(symbol, '1mo', '1d');
    rows = buildRowsFromHistory(history);
  }
  if (!rows.length) {
    throw new Error('Could not retrieve data for this ticker.');
  }

  const [info, seriesMap] = await Promise.all([
    fetchYahooQuoteInfo(symbol),
    fetchYahooFinancials(symbol),
  ]);

  const latestTradeDate = EASTERN_DATE_KEY_FORMATTER.format(new Date(rows.at(-1).date));
  const sessionRows = rows.filter(
    row => EASTERN_DATE_KEY_FORMATTER.format(new Date(row.date)) === latestTradeDate,
  );
  const activeSession = sessionRows.length ? sessionRows : rows;

  const price = activeSession.at(-1).close;
  let dayHigh = -Infinity;
  let dayLow = Infinity;
  let volumeTotal = 0;
  let pvSum = 0;

  for (const row of activeSession) {
    const high = Number.isFinite(row.high) ? row.high : row.close;
    const low = Number.isFinite(row.low) ? row.low : row.close;
    const vol = Number.isFinite(row.volume) ? row.volume : 0;
    if (high > dayHigh) dayHigh = high;
    if (low < dayLow) dayLow = low;
    const typical = (high + low + row.close) / 3;
    pvSum += typical * vol;
    volumeTotal += vol;
  }

  const sessionOpen = Number.isFinite(activeSession[0].open)
    ? activeSession[0].open
    : activeSession[0].close;
  const prevClose = Number.isFinite(info.previousClose)
    ? info.previousClose
    : Number.isFinite(history.previousClose)
      ? history.previousClose
      : sessionOpen;

  const vwap = volumeTotal > 0 ? pvSum / volumeTotal : price;
  const averageVolume = Number.isFinite(info.averageVolume10days)
    ? info.averageVolume10days
    : volumeTotal;
  const rvol = averageVolume > 0 ? volumeTotal / (averageVolume / 6.5) : 1.0;
  const gain24h = prevClose ? (price - prevClose) / prevClose : 0;
  const dropFromHigh = dayHigh ? (dayHigh - price) / dayHigh : 0;
  const rejectionPct =
    dayHigh > prevClose ? (dayHigh - price) / (dayHigh - prevClose) : 0;

  const shortMetrics = computeShortMetrics(seriesMap, info);

  const data = {
    symbol,
    price,
    day_high: dayHigh,
    day_low: dayLow,
    prev_close: prevClose,
    gain_24h: gain24h,
    drop_from_high: dropFromHigh,
    rejection_pct: rejectionPct,
    vwap,
    rvol,
    float_shares: info.floatShares,
    short_pct_float: info.shortPercentOfFloat,
    trade_date: latestTradeDate,
    ...shortMetrics,
  };

  const borrow = estimateBorrowStatus(data);
  const score = calculateShortScore(data);

  return {
    data,
    borrow,
    score,
    history: rows,
    updatedAt: new Date().toISOString(),
  };
}

app.get('/api/markets/:kind', async (req, res) => {
  const entry = MARKET_PAGES[req.params.kind];
  if (!entry) {
    return res.status(404).json({ error: 'Unknown market list.' });
  }

  res.set('Cache-Control', 'no-store');

  try {
    let pending = inFlightMarkets.get(req.params.kind);
    if (!pending) {
      pending = scrapeMarketMovers(entry.url).finally(() => {
        inFlightMarkets.delete(req.params.kind);
      });
      inFlightMarkets.set(req.params.kind, pending);
    }

    const stocks = await pending;
    res.json({
      name: entry.name,
      stocks,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    res.status(502).json({ error: `Could not load market data: ${error.message}` });
  }
});

app.get('/api/history/:symbol', async (req, res) => {
  const symbol = String(req.params.symbol || '').toUpperCase();
  const range = typeof req.query.range === 'string' ? req.query.range : '3mo';
  const interval = typeof req.query.interval === 'string' ? req.query.interval : '1d';

  if (!/^[A-Z0-9.^=_-]{1,20}$/.test(symbol)) {
    return res.status(400).json({ error: 'Invalid ticker.' });
  }
  if (!VALID_RANGES.has(range)) {
    return res.status(400).json({ error: 'Invalid range parameter.' });
  }
  if (!VALID_INTERVALS.has(interval)) {
    return res.status(400).json({ error: 'Invalid interval parameter.' });
  }

  try {
    const data = await cached(
      `history:${symbol}:${range}:${interval}`,
      () => fetchYahooHistory(symbol, range, interval),
      45_000,
    );
    res.json(data);
  } catch (error) {
    res.status(502).json({ error: `Could not load ${symbol}: ${error.message}` });
  }
});

async function fetchYahooOrderBook(symbol) {
  const json = await fetchYahooAuthedJson(
    crumb =>
      `https://query2.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(symbol)}&crumb=${encodeURIComponent(crumb)}`,
  );

  const quote = json.quoteResponse?.result?.[0];
  if (!quote) {
    throw new Error(`No quote data returned for ${symbol}.`);
  }

  const exchange = quote.fullExchangeName || quote.exchange || 'US';
  const bidPrice = toNumber(quote.bid, NaN);
  const askPrice = toNumber(quote.ask, NaN);
  // Yahoo Finance reports US equity L1 bidSize/askSize in 100-share round lots.
  const bidSize = toNumber(quote.bidSize, 0) * 100;
  const askSize = toNumber(quote.askSize, 0) * 100;

  const bids =
    Number.isFinite(bidPrice) && bidPrice > 0
      ? [{ level: 1, price: bidPrice, size: bidSize, exchange }]
      : [];
  const asks =
    Number.isFinite(askPrice) && askPrice > 0
      ? [{ level: 1, price: askPrice, size: askSize, exchange }]
      : [];

  const regularMarketPrice = toNumber(quote.regularMarketPrice, NaN);
  const preMarketPrice = toNumber(quote.preMarketPrice, NaN);
  const postMarketPrice = toNumber(quote.postMarketPrice, NaN);

  const lastPrice =
    quote.marketState === 'PRE' && Number.isFinite(preMarketPrice)
      ? preMarketPrice
      : (quote.marketState === 'POST' || quote.marketState === 'POSTPOST') &&
          Number.isFinite(postMarketPrice)
        ? postMarketPrice
        : regularMarketPrice;

  const hasBothSides = bids.length > 0 && asks.length > 0;
  const spread = hasBothSides ? asks[0].price - bids[0].price : null;
  const midPrice = hasBothSides ? (asks[0].price + bids[0].price) / 2 : null;
  const spreadPct = hasBothSides && midPrice ? (spread / midPrice) * 100 : null;

  return {
    symbol,
    level: 1,
    provider: 'Yahoo Finance (Level 1)',
    marketState: quote.marketState || 'UNKNOWN',
    exchange,
    lastPrice: Number.isFinite(lastPrice) ? lastPrice : null,
    regularMarketPrice: Number.isFinite(regularMarketPrice) ? regularMarketPrice : null,
    preMarketPrice: Number.isFinite(preMarketPrice) ? preMarketPrice : null,
    postMarketPrice: Number.isFinite(postMarketPrice) ? postMarketPrice : null,
    spread,
    spreadPct,
    midPrice,
    bids,
    asks,
    updatedAt: new Date().toISOString(),
  };
}

// Plug a Level 2 provider (e.g. Databento or IBKR) here when an API key is configured.
async function fetchOrderBook(symbol) {
  return fetchYahooOrderBook(symbol);
}

app.get('/api/orderbook/:symbol', async (req, res) => {
  const symbol = String(req.params.symbol || '').toUpperCase();
  if (!/^[A-Z0-9.^=_-]{1,20}$/.test(symbol)) {
    return res.status(400).json({ error: 'Invalid ticker.' });
  }

  res.set('Cache-Control', 'no-store');

  try {
    const data = await cached(
      `orderbook:${symbol}`,
      () => fetchOrderBook(symbol),
      3_000,
    );
    res.json(data);
  } catch (error) {
    res.status(502).json({ error: `Could not load order book for ${symbol}: ${error.message}` });
  }
});

app.get('/api/inspector/:symbol', async (req, res) => {
  const symbol = String(req.params.symbol || '').toUpperCase();
  if (!/^[A-Z0-9.^=_-]{1,20}$/.test(symbol)) {
    return res.status(400).json({ error: 'Invalid ticker.' });
  }

  try {
    const payload = await cached(
      `inspector:${symbol}`,
      () => fetchInspectorAnalysis(symbol),
      45_000,
    );
    res.json(payload);
  } catch (error) {
    res.status(502).json({ error: `Could not analyze ${symbol}: ${error.message}` });
  }
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.all('/api/*', (_req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

if (!process.env.VERCEL) {
  app.use(express.static(distDirectory));

  app.get('*', (_req, res, next) => {
    if (!fs.existsSync(indexHtmlPath)) {
      return res
        .status(503)
        .send('Frontend bundle not found. Run "npm run build" in React-Finance first.');
    }
    res.sendFile(indexHtmlPath, error => {
      if (error) next(error);
    });
  });

  app.listen(port, () => {
    console.log(`Market API listening on ${port}`);
  });
}

export default app;
