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

function formatYmdToIso(ymd) {
  if (!ymd || ymd.length !== 8) return null;
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
}

function parseNasdaqRegShoText(text) {
  const lines = String(text || '').trim().split(/\r?\n/);
  if (!lines.length || !/^Symbol\|/i.test(lines[0])) {
    return null;
  }

  const symbols = new Map();
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || !line.includes('|')) continue;
    const parts = line.split('|');
    const symbol = (parts[0] || '').trim().toUpperCase();
    if (!symbol) continue;
    symbols.set(symbol, {
      symbol,
      securityName: (parts[1] || '').trim(),
      marketCategory: (parts[2] || '').trim(),
      regShoFlag: (parts[3] || '').trim(),
      rule3210: (parts[4] || '').trim(),
    });
  }
  return symbols;
}

async function fetchNasdaqRegShoList() {
  const pageUrl = 'https://www.nasdaqtrader.com/trader.aspx?id=RegSHOThreshold';
  const candidateYmds = [];

  try {
    const pageResp = await fetch(pageUrl, {
      signal: AbortSignal.timeout(6_000),
      headers: { 'user-agent': YAHOO_USER_AGENT },
    });
    if (pageResp.ok) {
      const html = await pageResp.text();
      const match = html.match(/regsho\/nasdaqth(\d{8})\.txt/i);
      if (match?.[1]) {
        candidateYmds.push(match[1]);
      }
    }
  } catch {
    // Fall through to recent date probing below.
  }

  for (let daysBack = 0; daysBack < 7; daysBack += 1) {
    const dt = new Date(Date.now() - daysBack * 86_400_000);
    const ymd = EASTERN_DATE_KEY_FORMATTER.format(dt).replace(/-/g, '');
    if (!candidateYmds.includes(ymd)) {
      candidateYmds.push(ymd);
    }
  }

  for (const ymd of candidateYmds) {
    const txtUrl = `https://www.nasdaqtrader.com/dynamic/symdir/regsho/nasdaqth${ymd}.txt`;
    try {
      const resp = await fetch(txtUrl, {
        signal: AbortSignal.timeout(6_000),
        headers: { 'user-agent': YAHOO_USER_AGENT },
      });
      if (!resp.ok) continue;
      const text = await resp.text();
      const symbols = parseNasdaqRegShoText(text);
      if (symbols) {
        return {
          checked: true,
          asOfDate: formatYmdToIso(ymd),
          sourceUrl: txtUrl,
          totalListed: symbols.size,
          symbols,
          error: null,
        };
      }
    } catch {
      // Try next candidate date.
    }
  }

  return {
    checked: false,
    asOfDate: null,
    sourceUrl: pageUrl,
    totalListed: 0,
    symbols: new Map(),
    error: 'Could not reach Nasdaq Reg SHO threshold feed.',
  };
}

async function checkNasdaqRegSho(symbol) {
  const list = await cached('regsho:nasdaq', fetchNasdaqRegShoList, 15 * 60_000);
  const entry = list.symbols.get(symbol.toUpperCase()) || null;
  return {
    checked: list.checked,
    onThresholdList: Boolean(entry),
    asOfDate: list.asOfDate,
    sourceUrl: list.sourceUrl,
    totalListed: list.totalListed,
    securityName: entry?.securityName || null,
    marketCategory: entry?.marketCategory || null,
    rule3210: entry?.rule3210 === 'Y',
    error: list.error,
  };
}

async function fetchYahooNews(symbol) {
  try {
    const url = new URL('https://query1.finance.yahoo.com/v1/finance/search');
    url.searchParams.set('q', symbol);
    url.searchParams.set('quotesCount', '0');
    url.searchParams.set('newsCount', '12');

    const response = await fetch(url, {
      signal: AbortSignal.timeout(6_000),
      headers: { 'user-agent': YAHOO_USER_AGENT },
    });
    if (!response.ok) return [];

    const json = await response.json();
    const upper = symbol.toUpperCase();
    const rawItems = json.news || [];

    const relevant = rawItems.filter(item => {
      const tickers = (item.relatedTickers || []).map(t => String(t).toUpperCase());
      const titleUpper = String(item.title || '').toUpperCase();
      return tickers.includes(upper) || titleUpper.includes(upper);
    });

    const chosen = relevant.length ? relevant : rawItems.slice(0, 5);
    const nowMs = Date.now();

    return chosen
      .map(item => {
        const publishedMs = item.providerPublishTime ? item.providerPublishTime * 1000 : null;
        const ageHours = publishedMs ? Math.max(0, (nowMs - publishedMs) / 3_600_000) : null;
        return {
          title: item.title || 'Untitled',
          publisher: item.publisher || 'Unknown',
          link: item.link || '',
          publishedAt: publishedMs ? new Date(publishedMs).toISOString() : null,
          ageHours,
          isFresh: ageHours !== null && ageHours <= 48,
          relatedTickers: item.relatedTickers || [],
        };
      })
      .sort((a, b) => (a.ageHours ?? Infinity) - (b.ageHours ?? Infinity))
      .slice(0, 8);
  } catch {
    return [];
  }
}

const HARD_CATALYST_PATTERN =
  /\b(acquir\w*|acquisition|buyout|merger|take[- ]private|tender offer|fda approv\w*|fda clear\w*|phase\s*(?:iii|3)\b|breakthrough therapy|orphan drug|pivotal trial|primary endpoint|positive top-?line|beats? estimates|earnings beat|raises guidance|record revenue|revenue surges?|awarded .* contract|defense contract|government contract|multi-year contract|strategic investment)\b/i;

const DILUTION_PATTERN =
  /\b(public offering|direct offering|registered direct|private placement|shelf registration|form s-3|at-the-market|atm offering|warrant(?:s)?\b|reverse (?:stock )?split|delisting|deficiency notice|bankruptcy|chapter 11|sec investigation)\b/i;

const FLUFF_PR_PATTERN =
  /\b(non-binding|memorandum of understanding|mou\b|letter of intent|loi\b|pilot\b|to explore|exploratory|blockchain|crypto treasury|bitcoin treasury|ai initiative|metaverse|web3|fireside chat|presents at|conference)\b/i;

const MOVER_RECAP_PATTERN =
  /\b(top premarket|premarket gainers?|why .* stock is|what['’]s fueling|whats fueling|biggest movers?|midday movers?|stocks? to watch|moving .* today|surged over|skyrockets?|soars? \d+%)\b/i;

function classifyHeadline(title = '') {
  if (HARD_CATALYST_PATTERN.test(title)) {
    return { category: 'HARD_CATALYST', label: 'Hard Catalyst' };
  }
  if (DILUTION_PATTERN.test(title)) {
    return { category: 'DILUTION_BEARISH', label: 'Dilution / Supply' };
  }
  if (FLUFF_PR_PATTERN.test(title)) {
    return { category: 'FLUFF_PR', label: 'Fluff / MOU' };
  }
  if (MOVER_RECAP_PATTERN.test(title)) {
    return { category: 'MOVER_RECAP', label: 'Mover Recap' };
  }
  return { category: 'GENERAL', label: 'News' };
}

function analyzeNewsCatalyst(articles) {
  const classified = articles.map(article => ({
    ...article,
    ...classifyHeadline(article.title),
  }));

  const fresh = classified.filter(item => item.isFresh);
  const hasHardCatalyst = fresh.some(item => item.category === 'HARD_CATALYST');
  const hasDilution = fresh.some(item => item.category === 'DILUTION_BEARISH');
  const hasGeneral = fresh.some(item => item.category === 'GENERAL');
  const hasFluffOrRecap = fresh.some(
    item => item.category === 'FLUFF_PR' || item.category === 'MOVER_RECAP',
  );

  let verdict = 'NO_NEWS';
  let label = 'No Clear Catalyst (48h)';
  let tone = 'no-catalyst';
  let summary =
    'No fresh company catalyst found in Yahoo Finance news over the last 48 hours — possible sympathy, low-float squeeze, or unannounced move. Verify SEC EDGAR 8-K filings before shorting.';

  if (hasHardCatalyst) {
    verdict = 'HARD_CATALYST';
    label = 'Real Catalyst Detected';
    tone = 'danger';
    summary =
      'Fresh buyout, FDA, earnings, or major contract headline detected in the last 48 hours — high risk stepping in front of a fundamental re-rating.';
  } else if (hasDilution) {
    verdict = 'DILUTION_BEARISH';
    label = 'Dilution / Supply News';
    tone = 'short-friendly';
    summary =
      'Fresh offering, warrant, S-3, or reverse-split headline detected — overhead supply catalyst (still check borrow & squeeze risk).';
  } else if (hasGeneral) {
    verdict = 'GENERAL_NEWS';
    label = 'Fresh News — Read Headlines';
    tone = 'review';
    summary =
      'Fresh headline(s) published in the last 48 hours. Read the articles below and check SEC filings to confirm whether the move is justified.';
  } else if (hasFluffOrRecap) {
    verdict = 'FLUFF_ONLY';
    label = 'Weak / Fluff PR Only';
    tone = 'no-catalyst';
    summary =
      'Only non-binding MOU, exploratory pilot, or mover-recap headlines found in the last 48 hours — weak fundamental justification. Confirm no separate SEC 8-K exists.';
  }

  return {
    verdict,
    label,
    tone,
    summary,
    freshCount: fresh.length,
    totalCount: classified.length,
    articles: classified,
  };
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

function analyzeRollover(activeSession, dayHigh) {
  if (!activeSession.length || !dayHigh) {
    return {
      status: 'STILL_SQUEEZING',
      label: 'No rejection yet',
      lower_high_confirmed: false,
      bars_since_hod: 0,
      bounce_high: null,
    };
  }

  let hodIndex = 0;
  let bestHigh = -Infinity;
  activeSession.forEach((row, index) => {
    const high = Number.isFinite(row.high) ? row.high : row.close;
    if (high >= bestHigh) {
      bestHigh = high;
      hodIndex = index;
    }
  });

  const latestClose = activeSession.at(-1).close;
  const dropFromHigh = (dayHigh - latestClose) / dayHigh;
  const barsSinceHod = activeSession.length - 1 - hodIndex;

  let bounceHigh = null;
  let lowerHighConfirmed = false;

  if (barsSinceHod >= 6 && dropFromHigh >= 0.08) {
    const afterHod = activeSession.slice(hodIndex + 1);
    const split = Math.max(2, Math.floor(afterHod.length / 2));
    const retestSlice = afterHod.slice(split);
    if (retestSlice.length) {
      bounceHigh = retestSlice.reduce(
        (maxVal, row) => Math.max(maxVal, Number.isFinite(row.high) ? row.high : row.close),
        -Infinity,
      );
      if (bounceHigh < dayHigh * 0.97 && latestClose < bounceHigh) {
        lowerHighConfirmed = true;
      }
    }
  }

  if (lowerHighConfirmed) {
    return {
      status: 'CONFIRMED_LOWER_HIGH',
      label: 'Lower high confirmed',
      lower_high_confirmed: true,
      bars_since_hod: barsSinceHod,
      bounce_high: bounceHigh,
    };
  }

  if (dropFromHigh >= 0.05 && barsSinceHod >= 3) {
    return {
      status: 'INITIAL_PULLBACK',
      label: 'Pullback (unconfirmed)',
      lower_high_confirmed: false,
      bars_since_hod: barsSinceHod,
      bounce_high: bounceHigh,
    };
  }

  return {
    status: 'STILL_SQUEEZING',
    label: 'Near HOD / No rejection',
    lower_high_confirmed: false,
    bars_since_hod: barsSinceHod,
    bounce_high: bounceHigh,
  };
}

function evaluateGuardrails(data, rollover, borrow, regSho) {
  const squeezeReasons = [];

  if (regSho?.onThresholdList) {
    squeezeReasons.push(
      `LISTED ON NASDAQ REG SHO THRESHOLD LIST (as of ${regSho.asOfDate || 'latest filing'}) — persistent fails-to-deliver (FTDs) and mandatory close-out / forced buy-in risk.`,
    );
  }

  if (data.float_shares > 0 && data.float_shares < 5_000_000) {
    squeezeReasons.push('Micro-float (< 5M shares) — extreme supply squeeze and forced buy-in risk.');
  } else if (data.float_shares > 0 && data.float_shares < 10_000_000 && data.gain_24h > 0.4) {
    squeezeReasons.push('Low float (< 10M shares) with a large intraday spike.');
  }

  if (data.ctb_estimated && data.ctb_estimated > 50) {
    squeezeReasons.push(
      `Estimated borrow cost is ${data.ctb_estimated.toFixed(1)}% APY — severe HTB / Reg SHO recall risk.`,
    );
  }

  if (data.short_pct_float > 0.2) {
    squeezeReasons.push(
      `Short interest is ${(data.short_pct_float * 100).toFixed(1)}% of float — elevated squeeze and Reg SHO threshold risk.`,
    );
  }

  if (data.gain_24h >= 2.0 && rollover.status === 'STILL_SQUEEZING') {
    squeezeReasons.push(
      'Unconfirmed +200% parabolic spike near HOD — do NOT average into +200% / +400% / +600% rungs.',
    );
  }

  const extremeByRegSho = Boolean(regSho?.onThresholdList);
  const extremeByFloat =
    data.float_shares > 0 && data.float_shares < 5_000_000 && data.gain_24h >= 0.5;
  const extremeByCtb = Boolean(data.ctb_estimated && data.ctb_estimated > 50);
  const extremeBySpike = data.gain_24h >= 2.0 && rollover.status === 'STILL_SQUEEZING';

  const squeezeRisk =
    extremeByRegSho || extremeByCtb || extremeByFloat || extremeBySpike
      ? 'EXTREME'
      : squeezeReasons.length >= 2 ||
          data.short_pct_float > 0.2 ||
          (data.float_shares > 0 && data.float_shares < 10_000_000 && data.gain_24h > 0.4)
        ? 'HIGH'
        : squeezeReasons.length === 1 || data.gain_24h >= 1.0
          ? 'MODERATE'
          : 'LOW';

  const sizeMultiplier =
    squeezeRisk === 'EXTREME'
      ? 0.25
      : squeezeRisk === 'HIGH'
        ? 0.5
        : squeezeRisk === 'MODERATE'
          ? 0.75
          : 1.0;

  const scalingRule =
    rollover.status === 'CONFIRMED_LOWER_HIGH'
      ? 'Lower high confirmed off HOD. Only add on failed bounces strictly inside your upfront exposure cap — never blindly by % rungs.'
      : rollover.status === 'INITIAL_PULLBACK'
        ? 'Initial pullback off HOD, but no confirmed lower high yet. Keep size capped and cut above HOD rather than scaling against a re-squeeze.'
        : 'DO NOT SCALE IN — price has not rejected HOD. Never average blindly at +200%, +400%, or +600%; cut or wait for a confirmed lower high.';

  const hasWeakFundamentals =
    (data.z_score !== null && data.z_score < 1.8) ||
    (data.f_score !== null && data.f_score <= 2) ||
    (data.cash_runway_months !== null && data.cash_runway_months < 6);

  const fundamentalSqueezeWarning =
    hasWeakFundamentals && (squeezeRisk === 'EXTREME' || squeezeRisk === 'HIGH')
      ? 'Weak fundamentals do NOT protect against a short-term supply squeeze, HTB recall, or Reg SHO forced buy-in.'
      : null;

  return {
    squeeze_risk: squeezeRisk,
    squeeze_reasons: squeezeReasons,
    size_multiplier: sizeMultiplier,
    rollover,
    scaling_rule: scalingRule,
    fundamental_squeeze_warning: fundamentalSqueezeWarning,
    reg_sho_risk:
      Boolean(regSho?.onThresholdList) ||
      squeezeRisk === 'EXTREME' ||
      data.short_pct_float > 0.2 ||
      borrow.status.includes('Hard to Borrow'),
  };
}

function calculateShortScore(data, rollover, guardrails, news, regSho) {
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

  if (rollover.lower_high_confirmed) {
    score += 15;
    boosters.push({ points: 15, description: 'Confirmed lower high / rejection off day high.' });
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
    penalties.push({ points: -30, description: 'Price is still within 5% of the day high — do not scale in.' });
  }
  if (data.gain_24h >= 2.0 && !rollover.lower_high_confirmed) {
    score -= 25;
    penalties.push({
      points: -25,
      description: 'Unconfirmed +200% parabolic spike — avoid averaging against a squeeze.',
    });
  }
  if (data.ctb_estimated && data.ctb_estimated > 50) {
    score -= 15;
    penalties.push({ points: -15, description: 'Estimated borrow cost is above 50% APY.' });
  }
  if (data.short_pct_float > 0.2) {
    score -= 20;
    penalties.push({
      points: -20,
      description: 'Short interest exceeds 20% of float — high squeeze & Reg SHO risk.',
    });
  }
  if (regSho?.onThresholdList) {
    score -= 35;
    penalties.push({
      points: -35,
      description: `Listed on Nasdaq Reg SHO Threshold List (${regSho.asOfDate || 'latest'}) — mandatory close-out & forced buy-in risk.`,
    });
  }
  if (news?.verdict === 'HARD_CATALYST') {
    score -= 25;
    penalties.push({
      points: -25,
      description: 'Fresh hard catalyst in last 48h news (buyout/FDA/earnings/contract).',
    });
  } else if (news?.verdict === 'DILUTION_BEARISH') {
    score += 10;
    boosters.push({
      points: 10,
      description: 'Fresh dilution / offering / reverse-split news in last 48h.',
    });
  } else if (
    data.gain_24h >= 0.5 &&
    (news?.verdict === 'NO_NEWS' || news?.verdict === 'FLUFF_ONLY')
  ) {
    score += 10;
    boosters.push({
      points: 10,
      description: 'Spiking with no hard catalyst found in last 48h news (verify SEC filings).',
    });
  }

  const finalScore = Math.max(0, Math.min(100, score));
  const status =
    regSho?.onThresholdList
      ? 'REG SHO RISK'
      : guardrails.squeeze_risk === 'EXTREME' && rollover.status === 'STILL_SQUEEZING'
        ? 'SQUEEZE RISK'
        : news?.verdict === 'HARD_CATALYST' && finalScore >= 55
          ? 'CATALYST CAUTION'
          : finalScore >= 75 &&
              data.price > data.vwap &&
              data.drop_from_high > 0.05 &&
              guardrails.squeeze_risk !== 'EXTREME'
            ? 'TRIGGER'
            : finalScore >= 55 && rollover.status === 'STILL_SQUEEZING'
              ? 'WAIT FOR ROLLOVER'
              : finalScore >= 55
                ? 'ARMED'
                : 'CANDIDATE';

  const message =
    status === 'REG SHO RISK'
      ? `ON NASDAQ REG SHO THRESHOLD LIST (${regSho.asOfDate || 'latest'}) — high forced buy-in & squeeze risk. Avoid scaling or pass.`
      : status === 'SQUEEZE RISK'
        ? 'Active squeeze / extreme borrow risk. Do NOT scale into +200%/+400%/+600% rungs — verify locate and wait for rejection.'
        : status === 'CATALYST CAUTION'
          ? 'Fresh hard catalyst detected in news — verify whether the spike is a genuine fundamental re-rating before shorting.'
          : status === 'TRIGGER'
            ? 'Extended above VWAP with rejection off HOD. Cap total exposure upfront and confirm locate stability.'
            : status === 'WAIT FOR ROLLOVER'
              ? 'Extended, but still near HOD. Wait for a confirmed lower high before committing size.'
              : status === 'ARMED'
                ? 'Monitor price action and confirmation above VWAP within your hard ticker exposure cap.'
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

  const [info, seriesMap, rawNews, regSho] = await Promise.all([
    fetchYahooQuoteInfo(symbol),
    fetchYahooFinancials(symbol),
    fetchYahooNews(symbol),
    checkNasdaqRegSho(symbol),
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

  const rollover = analyzeRollover(activeSession, dayHigh);
  const borrow = estimateBorrowStatus(data);
  const guardrails = evaluateGuardrails(data, rollover, borrow, regSho);
  const news = analyzeNewsCatalyst(rawNews);
  const score = calculateShortScore(data, rollover, guardrails, news, regSho);

  return {
    data,
    borrow,
    guardrails,
    regSho,
    news,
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
