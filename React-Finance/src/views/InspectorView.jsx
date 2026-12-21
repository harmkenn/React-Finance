import { useEffect, useMemo, useState } from 'react';
import { Chart } from '../components/Chart';
import { Metric } from '../components/Metric';
import { TickerSelect } from '../components/TickerSelect';
import { money, number } from '../utils/format';

const SIZING_STORAGE_KEY = 'rf-inspector-sizing-v1';
const WASH_SALE_STORAGE_KEY = 'rf-inspector-washsale-v1';
const WASH_SALE_DAYS = 30;

function readStorage(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function formatSigned(value, digits = 1, suffix = '%') {
  const num = Number(value);
  if (!Number.isFinite(num)) return 'N/A';
  return `${num >= 0 ? '+' : ''}${num.toFixed(digits)}${suffix}`;
}

function getCriteriaStatus(value, predicate) {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return { text: '—', className: 'unknown' };
  }
  return predicate
    ? { text: '✓ Match', className: 'match' }
    : { text: '× No', className: 'no' };
}

function getWashSaleDaysRemaining(isoDate) {
  if (!isoDate) return 0;
  const logged = new Date(`${isoDate}T00:00:00`);
  if (Number.isNaN(logged.getTime())) return 0;
  const elapsedDays = Math.floor((Date.now() - logged.getTime()) / 86_400_000);
  return Math.max(0, WASH_SALE_DAYS - elapsedDays);
}

function getLocalTodayIso() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function isYearEndWashWindow() {
  const month = new Date().getMonth(); // 0-indexed (11 = December)
  return month === 11;
}

function formatAgeHours(ageHours) {
  if (!Number.isFinite(ageHours)) return '';
  if (ageHours < 1) return `${Math.max(1, Math.round(ageHours * 60))}m ago`;
  if (ageHours < 48) return `${Math.round(ageHours)}h ago`;
  return `${Math.round(ageHours / 24)}d ago`;
}

function NewsCatalystPanel({ ticker, news }) {
  if (!news) return null;

  const articles = news.articles || [];
  const verdictTone = news.tone || 'review';

  return (
    <section className={`surface inspector-section news-panel tone-${verdictTone}`}>
      <div className="guardrail-header">
        <div className="chart-heading">
          <h3>News &amp; Catalyst Check (Last 48h)</h3>
          <span className={`catalyst-badge tone-${verdictTone}`}>{news.label}</span>
        </div>
        <span className="section-caption">
          {news.freshCount} fresh (≤48h) · {news.totalCount} recent headlines
        </span>
      </div>

      <p className="news-summary">{news.summary}</p>

      {articles.length > 0 ? (
        <ul className="news-list">
          {articles.slice(0, 6).map((article, index) => (
            <li
              key={`${article.link || article.title}-${index}`}
              className={`news-item ${article.isFresh ? 'fresh' : 'older'}`}
            >
              <div className="news-item-meta">
                <span className={`news-cat-tag cat-${article.category.toLowerCase()}`}>
                  {article.label}
                </span>
                {article.isFresh && <span className="news-fresh-tag">≤48h</span>}
                <span className="news-publisher">{article.publisher}</span>
                {article.ageHours !== null && (
                  <span className="news-age">{formatAgeHours(article.ageHours)}</span>
                )}
              </div>
              {article.link ? (
                <a
                  href={article.link}
                  target="_blank"
                  rel="noreferrer"
                  className="news-title-link"
                >
                  {article.title}
                </a>
              ) : (
                <span className="news-title-link">{article.title}</span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <div className="empty-state news-empty">
          No recent Yahoo Finance news articles found for {ticker}.
        </div>
      )}

      <div className="guardrail-links">
        <span className="section-caption">Verify filings &amp; press releases directly:</span>
        <a
          href={`https://www.sec.gov/edgar/search/#/q=${encodeURIComponent(ticker)}`}
          target="_blank"
          rel="noreferrer"
        >
          SEC EDGAR (8-K / S-3) ↗
        </a>
        <a
          href={`https://stockanalysis.com/stocks/${encodeURIComponent(ticker.toLowerCase())}/`}
          target="_blank"
          rel="noreferrer"
        >
          StockAnalysis News ↗
        </a>
        <a
          href={`https://finance.yahoo.com/quote/${encodeURIComponent(ticker)}/news/`}
          target="_blank"
          rel="noreferrer"
        >
          Yahoo Finance News ↗
        </a>
      </div>
    </section>
  );
}

function ScorePointsColumn({ title, points, emptyMessage, className }) {
  return (
    <div className={`score-breakdown-column ${className}`}>
      <h3>{title}</h3>
      <ul>
        {points.length ? (
          points.map((item, index) => (
            <li key={`${item.description}-${index}`}>
              <strong>{item.points >= 0 ? `+${item.points}` : item.points}</strong>
              {`: ${item.description}`}
            </li>
          ))
        ) : (
          <li>{emptyMessage}</li>
        )}
      </ul>
    </div>
  );
}

function GuardrailsPanel({ guardrails, borrow, regSho }) {
  if (!guardrails) return null;
  const riskLevel = guardrails.squeeze_risk || 'LOW';
  const riskClass = riskLevel.toLowerCase();
  const rollover = guardrails.rollover || {};
  const rolloverClass =
    rollover.status === 'CONFIRMED_LOWER_HIGH'
      ? 'confirmed'
      : rollover.status === 'INITIAL_PULLBACK'
        ? 'pullback'
        : 'squeezing';

  return (
    <section className={`surface guardrail-panel risk-${riskClass}`}>
      <div className="guardrail-header">
        <div className="chart-heading">
          <h3>Pre-Trade Short Guardrails</h3>
          <span className={`risk-badge risk-${riskClass}`}>
            Squeeze Risk: {riskLevel}
          </span>
          <span className={`rollover-badge ${rolloverClass}`}>
            {rollover.label || 'No rejection yet'}
          </span>
          {regSho?.checked ? (
            <span className={`regsho-badge ${regSho.onThresholdList ? 'listed' : 'clear'}`}>
              {regSho.onThresholdList
                ? `⚠ ON NASDAQ REG SHO (${regSho.asOfDate || 'latest'})`
                : `✓ Clear: Nasdaq Reg SHO (${regSho.asOfDate || 'latest'})`}
            </span>
          ) : (
            <span className="regsho-badge unknown">Reg SHO check unavailable</span>
          )}
        </div>
        <span className="section-caption">
          Max cap throttle: {Math.round((guardrails.size_multiplier ?? 1) * 100)}% · {borrow?.status}
        </span>
      </div>

      {regSho?.onThresholdList && (
        <div className="guardrail-regsho-alert">
          <strong>NASDAQ REG SHO THRESHOLD ALERT:</strong> This ticker is on the official Nasdaq
          Reg SHO Threshold List as of <strong>{regSho.asOfDate}</strong>
          {regSho.securityName ? ` (${regSho.securityName})` : ''}. Persistent fails-to-deliver
          (FTDs) trigger mandatory close-out rules and sudden forced buy-ins at unfavorable prints.{' '}
          {regSho.sourceUrl && (
            <a href={regSho.sourceUrl} target="_blank" rel="noreferrer">
              View official Nasdaq file ↗
            </a>
          )}
        </div>
      )}

      <div className="guardrail-rule-box">
        <strong>Inverted Scaling Rule: </strong>
        <span>{guardrails.scaling_rule}</span>
      </div>

      {guardrails.fundamental_squeeze_warning && (
        <div className="guardrail-warning-banner">
          {guardrails.fundamental_squeeze_warning}
        </div>
      )}

      {guardrails.squeeze_reasons?.length > 0 && (
        <ul className="guardrail-reasons">
          {guardrails.squeeze_reasons.map((reason, index) => (
            <li key={index}>{reason}</li>
          ))}
        </ul>
      )}

      <div className="guardrail-meter-note">
        <strong>Same-day exit &amp; broker meter check:</strong> Closing same day typically avoids
        overnight borrow accruals, but halts, illiquidity, or forced buy-ins can carry you past the
        bell. Confirm your broker&apos;s locate fee (flat vs. usage), partial-fill billing, and
        exact EOD cutoff before entering.
      </div>

      <div className="guardrail-links">
        <span className="section-caption">
          {regSho?.checked
            ? `Auto-checked ${regSho.totalListed} Nasdaq Reg SHO symbols (${regSho.asOfDate}). For NYSE-listed tickers, also check:`
            : 'Pre-check Reg SHO / Threshold exposure before sizing up:'}
        </span>
        <a
          href={regSho?.sourceUrl || 'https://www.nasdaqtrader.com/trader.aspx?id=RegSHOThreshold'}
          target="_blank"
          rel="noreferrer"
        >
          Nasdaq Reg SHO List ↗
        </a>
        <a
          href="https://www.nyse.com/regulation/threshold-securities"
          target="_blank"
          rel="noreferrer"
        >
          NYSE Threshold List ↗
        </a>
      </div>
    </section>
  );
}

function ExposurePlanner({ data, guardrails }) {
  const [sizing, setSizing] = useState(() =>
    readStorage(SIZING_STORAGE_KEY, { maxExposure: 10000, maxLoss: 1000 }),
  );
  const [customStop, setCustomStop] = useState('');

  useEffect(() => {
    setCustomStop('');
  }, [data?.symbol]);

  const updateSizing = (field, raw) => {
    const next = { ...sizing, [field]: Math.max(0, Number(raw) || 0) };
    setSizing(next);
    writeStorage(SIZING_STORAGE_KEY, next);
  };

  if (!data || !Number.isFinite(data.price) || data.price <= 0) return null;

  const defaultStop = Number((Math.max(data.day_high || data.price, data.price) * 1.05).toFixed(2));
  const stopPrice = customStop !== '' ? Number(customStop) : defaultStop;
  const multiplier = guardrails?.size_multiplier ?? 1;
  const throttledExposure = sizing.maxExposure * multiplier;

  const exposureShares = Math.floor(throttledExposure / data.price);
  const riskPerShare = Number.isFinite(stopPrice) && stopPrice > data.price ? stopPrice - data.price : NaN;
  const riskShares = Number.isFinite(riskPerShare) && riskPerShare > 0
    ? Math.floor(sizing.maxLoss / riskPerShare)
    : exposureShares;

  const hardShareCap = Math.max(0, Math.min(exposureShares, riskShares));
  const committedNotional = hardShareCap * data.price;
  const stopLossDollars = Number.isFinite(riskPerShare) ? hardShareCap * riskPerShare : NaN;
  const forcedCover50 = hardShareCap * data.price * 0.5;
  const forcedCover100 = hardShareCap * data.price;
  const dailyOvernightBorrow =
    data.ctb_estimated !== null && committedNotional > 0
      ? (committedNotional * (data.ctb_estimated / 100)) / 360
      : null;

  return (
    <section className="surface inspector-section">
      <div className="chart-heading exposure-heading">
        <h3>Hard Upfront Ticker Exposure Cap</h3>
        <span className="section-caption">
          Treat initial size as your max risk budget — never assume a clean ladder-out before a
          squeeze
        </span>
      </div>

      <div className="exposure-inputs">
        <label className="exposure-field">
          <span className="inspector-label">Max Ticker Exposure ($)</span>
          <input
            type="number"
            min="0"
            step="500"
            className="sidebar-input"
            value={sizing.maxExposure}
            onChange={event => updateSizing('maxExposure', event.target.value)}
          />
        </label>

        <label className="exposure-field">
          <span className="inspector-label">Max Loss on Ticker ($)</span>
          <input
            type="number"
            min="0"
            step="100"
            className="sidebar-input"
            value={sizing.maxLoss}
            onChange={event => updateSizing('maxLoss', event.target.value)}
          />
        </label>

        <label className="exposure-field">
          <span className="inspector-label">Hard Cut / Stop Price ($)</span>
          <input
            type="number"
            min="0"
            step="0.01"
            className="sidebar-input"
            placeholder={String(defaultStop)}
            value={customStop !== '' ? customStop : defaultStop}
            onChange={event => setCustomStop(event.target.value)}
          />
        </label>
      </div>

      <div className="inspector-detail-grid">
        <Metric
          label={`Squeeze-Adjusted Cap (${Math.round(multiplier * 100)}%)`}
          value={money(throttledExposure, 0)}
          variant="inspector"
        />
        <Metric
          label="Hard Share Cap (Total)"
          value={`${number(hardShareCap)} sh (${money(committedNotional, 0)})`}
          variant="inspector"
        />
        <Metric
          label="Planned Loss at Hard Stop"
          value={Number.isFinite(stopLossDollars) ? `-${money(stopLossDollars, 0)}` : 'Stop <= price'}
          variant="inspector"
        />
        <Metric
          label="Forced Buy-In Stress (+50%)"
          value={`-${money(forcedCover50, 0)}`}
          variant="inspector"
        />
        <Metric
          label="Forced Buy-In Stress (+100%)"
          value={`-${money(forcedCover100, 0)}`}
          variant="inspector"
        />
        <Metric
          label={
            data.ctb_estimated !== null
              ? `Est. Overnight Borrow (${data.ctb_estimated.toFixed(1)}% APY)`
              : 'Est. Overnight Borrow / Day'
          }
          value={
            dailyOvernightBorrow !== null
              ? `${money(dailyOvernightBorrow)}/day if held past bell`
              : 'N/A'
          }
          variant="inspector"
        />
      </div>
    </section>
  );
}

function WashSaleGuardrail({ ticker }) {
  const [log, setLog] = useState(() => readStorage(WASH_SALE_STORAGE_KEY, {}));
  const [lossInput, setLossInput] = useState('');

  const persist = next => {
    setLog(next);
    writeStorage(WASH_SALE_STORAGE_KEY, next);
  };

  const todayIso = getLocalTodayIso();
  const yearEnd = isYearEndWashWindow();
  const entry = log[ticker];
  const daysRemaining = entry ? getWashSaleDaysRemaining(entry.date) : 0;
  const isLocked = daysRemaining > 0;
  const isSameDayRedCover = Boolean(isLocked && entry?.date === todayIso);

  const activeLockouts = useMemo(
    () =>
      Object.entries(log)
        .map(([sym, item]) => ({
          symbol: sym,
          daysLeft: getWashSaleDaysRemaining(item?.date),
          loss: item?.loss || 0,
          sameDay: item?.date === todayIso,
          count: item?.count || 1,
        }))
        .filter(item => item.daysLeft > 0)
        .sort((a, b) => b.daysLeft - a.daysLeft),
    [log, todayIso],
  );

  const handleLogLoss = () => {
    const parsedLoss = Math.abs(Number(lossInput) || 0);
    const prev = log[ticker];
    const prevActive = prev && getWashSaleDaysRemaining(prev.date) > 0;
    persist({
      ...log,
      [ticker]: {
        date: todayIso,
        loss: prevActive ? (prev.loss || 0) + parsedLoss : parsedLoss,
        count: prevActive ? (prev.count || 1) + 1 : 1,
      },
    });
    setLossInput('');
  };

  const handleClear = sym => {
    const next = { ...log };
    delete next[sym];
    persist(next);
  };

  return (
    <section className={`surface inspector-section ${isLocked ? 'washsale-locked' : ''}`.trim()}>
      <div className="chart-heading exposure-heading">
        <h3>Same-Day Cooldown &amp; 30-Day Wash-Sale Guardrail</h3>
        <span className="section-caption">
          True economic scoreboard = Realized Gain + Deferred Loss
        </span>
      </div>

      {yearEnd && (
        <div className="guardrail-yearend-banner">
          <strong>Year-End Wash-Sale Window (December):</strong> Re-shorting a ticker within 30
          days of a red cover — including the <em>same day</em> — can fragment lots, distort cost
          basis, and defer losses across tax years.
        </div>
      )}

      {isSameDayRedCover ? (
        <div className="guardrail-warning-banner">
          <strong>
            SAME-DAY RED-COVER COOLDOWN ACTIVE ({ticker}
            {entry.count > 1 ? ` · ${entry.count} red covers logged` : ''}):
          </strong>{' '}
          You already covered {ticker} for a loss today
          {entry.loss ? ` (-${money(entry.loss, 0)})` : ''}. Even same-day re-entries trigger U.S.
          wash-sale adjustments and stack fragmented lots. Do not re-short {ticker} today (
          {daysRemaining} days remaining in the 30-day window).
        </div>
      ) : isLocked ? (
        <div className="guardrail-warning-banner">
          <strong>WASH-SALE LOCKOUT ({daysRemaining} days left for {ticker}):</strong> Logged a
          red cover on {entry.date}
          {entry.loss ? ` (-${money(entry.loss, 0)})` : ''}. Re-entering inside 30 days defers
          losses, inflates cost basis, and hides true economic P&amp;L. Stay one-and-done.
        </div>
      ) : (
        <p className="intro-copy washsale-note">
          No red cover logged for <strong>{ticker}</strong>. If you buy to cover for a loss, log it
          here immediately to enforce a <strong>same-day cooldown</strong> and 30-day wash-sale
          lockout.
        </p>
      )}

      <div className="washsale-controls">
        <input
          type="number"
          min="0"
          step="50"
          className="sidebar-input washsale-input"
          placeholder="Optional red-cover loss ($)"
          value={lossInput}
          onChange={event => setLossInput(event.target.value)}
        />
        <button type="button" className="add-button" onClick={handleLogLoss}>
          Log red cover on {ticker}
        </button>
        {isLocked && (
          <button
            type="button"
            className="chart-tool-btn washsale-clear-btn"
            onClick={() => handleClear(ticker)}
          >
            Clear {ticker} lockout
          </button>
        )}
      </div>

      {activeLockouts.length > 0 && (
        <div className="washsale-pills">
          <span className="section-caption">Active cooldowns / wash-sale lockouts:</span>
          {activeLockouts.map(item => (
            <span key={item.symbol} className="washsale-pill">
              {item.symbol} · {item.sameDay ? 'Same-day cooldown' : `${item.daysLeft}d left`}
              {item.count > 1 ? ` (${item.count}×)` : ''}
              <button
                type="button"
                aria-label={`Remove ${item.symbol} lockout`}
                onClick={() => handleClear(item.symbol)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
    </section>
  );
}

function CriteriaPanel({ data, score, regSho }) {
  const criteriaRows = [
    {
      metric: 'Nasdaq Reg SHO List',
      target: 'Not Listed (Clean)',
      value: regSho?.checked ? !regSho.onThresholdList : null,
      valueText: regSho?.checked
        ? regSho.onThresholdList
          ? `LISTED (${regSho.asOfDate || 'latest'})`
          : `Clear (${regSho.asOfDate || 'latest'})`
        : 'Unavailable',
      predicate: Boolean(regSho?.checked && !regSho.onThresholdList),
    },
    {
      metric: 'Altman Z-Score',
      target: '< 1.8 (Distress)',
      value: data.z_score,
      valueText: data.z_score !== null ? data.z_score.toFixed(2) : 'N/A',
      predicate: data.z_score !== null && data.z_score < 1.8,
    },
    {
      metric: 'Piotroski F-Score',
      target: '0 - 2 (Weak)',
      value: data.f_score,
      valueText: data.f_score !== null ? `${data.f_score}/9` : 'N/A',
      predicate: data.f_score !== null && data.f_score <= 2,
    },
    {
      metric: 'Cash Runway',
      target: '< 6 Months',
      value: data.cash_runway_months,
      valueText:
        data.cash_runway_months !== null
          ? `${data.cash_runway_months.toFixed(1)} months`
          : 'N/A',
      predicate: data.cash_runway_months !== null && data.cash_runway_months < 6,
    },
    {
      metric: 'Cost to Borrow (CTB)',
      target: '< 20% APY',
      value: data.ctb_estimated,
      valueText:
        data.ctb_estimated !== null ? `${data.ctb_estimated.toFixed(1)}% APY` : 'N/A',
      predicate: data.ctb_estimated !== null && data.ctb_estimated < 20,
    },
    {
      metric: 'Shares Growth YoY',
      target: '> 20% (Active Dilution)',
      value: data.share_growth_yoy,
      valueText:
        data.share_growth_yoy !== null
          ? formatSigned(data.share_growth_yoy, 1, '%')
          : 'N/A',
      predicate: data.share_growth_yoy !== null && data.share_growth_yoy > 20,
    },
    {
      metric: 'Short Interest / Float',
      target: '< 15% (Low Squeeze)',
      value: data.short_pct_float,
      valueText:
        data.short_pct_float !== null && data.short_pct_float !== undefined
          ? `${(data.short_pct_float * 100).toFixed(1)}%`
          : 'N/A',
      predicate:
        data.short_pct_float !== null &&
        data.short_pct_float !== undefined &&
        data.short_pct_float < 0.15,
    },
  ];

  return (
    <div className="criteria-panel">
      <div className="criteria-header">
        <div className="criteria-icon">▣</div>
        <h3>Short Candidate Target Criteria</h3>
      </div>

      <table className="criteria-table">
        <thead>
          <tr>
            <th>Metric</th>
            <th>Target Signal</th>
            <th>Current</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {criteriaRows.map(row => {
            const status = getCriteriaStatus(row.value, row.predicate);
            return (
              <tr key={row.metric} className="criteria-row">
                <td className="criteria-metric">{row.metric}</td>
                <td className="criteria-target">{row.target}</td>
                <td className="criteria-value">{row.valueText}</td>
                <td className={`criteria-status ${status.className}`}>{status.text}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <div className="score-breakdown">
        <ScorePointsColumn
          title="Positive Exhaustion Points"
          points={score.boosters || []}
          emptyMessage="No positive setup points triggered."
          className="score-boosters"
        />
        <ScorePointsColumn
          title="Warning Penalties"
          points={score.penalties || []}
          emptyMessage="No active warning penalties."
          className="score-penalties"
        />
      </div>
    </div>
  );
}

export function InspectorView({ ticker, tickers, onTickerChange, refresh, onRefresh }) {
  const [state, setState] = useState({ loading: true, payload: null, error: '' });

  useEffect(() => {
    if (!ticker) return;

    const controller = new AbortController();
    setState(prev => ({ ...prev, loading: true, error: '' }));

    fetch(`/api/inspector/${encodeURIComponent(ticker)}`, { signal: controller.signal })
      .then(async response => {
        const json = await response.json();
        if (!response.ok) throw new Error(json.error || 'Could not retrieve data for this ticker.');
        return json;
      })
      .then(payload => {
        setState({ loading: false, payload, error: '' });
      })
      .catch(error => {
        if (error.name === 'AbortError') return;
        setState(prev => ({ ...prev, loading: false, error: error.message }));
      });

    return () => controller.abort();
  }, [ticker, refresh]);

  const data = state.payload?.data;
  const score = state.payload?.score;
  const borrow = state.payload?.borrow;
  const guardrails = state.payload?.guardrails;
  const regSho = state.payload?.regSho;
  const news = state.payload?.news;
  const history = state.payload?.history || [];

  const headlineMetrics = data
    ? [
        ['Short score', `${score.score}/100`],
        ['Signal state', score.status],
        ['Current price', `${money(data.price)} (${formatSigned(data.gain_24h * 100, 1, '%')})`],
        ['Borrow outlook', borrow.status],
      ]
    : [
        ['Short score', '—'],
        ['Signal state', '—'],
        ['Current price', '—'],
        ['Borrow outlook', '—'],
      ];

  const technicalMetrics = data
    ? [
        ['Day high', money(data.day_high)],
        ['Previous close', money(data.prev_close)],
        ['Drop from high', `${(data.drop_from_high * 100).toFixed(1)}%`],
        ['Rollover check', guardrails?.rollover?.label || '—'],
        ['Today VWAP', `${money(data.vwap)} (${formatSigned(score.vwap_diff, 1, '%')})`],
        ['RVOL proxy', `${data.rvol.toFixed(1)}x`],
        ['Float size', data.float_shares ? `${(data.float_shares / 1e6).toFixed(1)}M` : 'N/A'],
        ['Borrow note', borrow.reason],
      ]
    : [];

  const fundamentalMetrics = data
    ? [
        ['Altman Z-Score', data.z_score !== null ? data.z_score.toFixed(2) : 'N/A'],
        ['Piotroski F-Score', data.f_score !== null ? `${data.f_score}/9` : 'N/A'],
        [
          'Cash runway',
          data.cash_runway_months !== null ? `${data.cash_runway_months.toFixed(1)} months` : 'N/A',
        ],
        [
          'Monthly cash burn',
          data.cash_burn_monthly ? `$${(data.cash_burn_monthly / 1e6).toFixed(2)}M` : 'N/A',
        ],
        [
          'Estimated CTB',
          data.ctb_estimated !== null ? `${data.ctb_estimated.toFixed(1)}% APY` : 'N/A',
        ],
        [
          'Share dilution',
          data.share_growth_yoy !== null
            ? `${formatSigned(data.share_growth_yoy, 1, '%')} YoY`
            : 'N/A',
        ],
      ]
    : [];

  const referenceLines = data
    ? [
        {
          value: data.prev_close,
          label: `Prev Close (${money(data.prev_close)})`,
          color: '#9aa59f',
          dash: 'dash',
        },
        {
          value: data.vwap,
          label: `VWAP (${money(data.vwap)})`,
          color: '#ffa500',
          dash: 'dot',
        },
      ]
    : [];

  return (
    <>
      <div className="section-header">
        <div>
          <h2>Single-Ticker Parabolic Short Inspector</h2>
          <p className="intro-copy">
            Evaluate parabolic single-day spikes, VWAP extension, squeeze guardrails, borrow risk,
            and fundamental stress.
          </p>
        </div>
      </div>

      <div className="inspector-controls">
        <label className="inspector-ticker">
          <span className="sr-only">Ticker</span>
          <TickerSelect value={ticker} tickers={tickers} onChange={onTickerChange} />
        </label>
        <button type="button" className="add-button" onClick={onRefresh}>
          Analyze stock
        </button>
      </div>

      <div className="status-message">
        {state.error ||
          (state.loading
            ? `Analyzing ${ticker}…`
            : data
              ? `${data.symbol} · ${score.message}`
              : 'Select a ticker to inspect.')}
      </div>

      <div className="inspector-grid">
        {headlineMetrics.map(([label, value]) => (
          <Metric key={label} label={label} value={value} variant="inspector" />
        ))}
      </div>

      <GuardrailsPanel guardrails={guardrails} borrow={borrow} regSho={regSho} />

      <NewsCatalystPanel ticker={ticker} news={news} />

      <WashSaleGuardrail ticker={ticker} />

      <ExposurePlanner data={data} guardrails={guardrails} />

      {data && <CriteriaPanel data={data} score={score} regSho={regSho} />}

      <section className="surface inspector-section">
        <h3>Intraday Baseline Chart (5-Day · US/Eastern)</h3>
        <Chart
          rows={history}
          title={`${ticker} intraday baseline`}
          mode="line"
          lineColor="#00B4D8"
          shadeExtendedHours
          referenceLines={referenceLines}
        />
      </section>

      <section className="surface inspector-section">
        <h3>Technical Breakdown</h3>
        {technicalMetrics.length ? (
          <div className="inspector-detail-grid">
            {technicalMetrics.map(([label, value]) => (
              <Metric key={label} label={label} value={value} variant="inspector" />
            ))}
          </div>
        ) : (
          <div className="empty-state">
            {state.error || (state.loading ? 'Loading technical metrics…' : 'No data available.')}
          </div>
        )}
      </section>

      <section className="surface inspector-section">
        <h3>Micro-Cap Short Fundamentals &amp; Criteria</h3>
        {fundamentalMetrics.length ? (
          <div className="inspector-detail-grid">
            {fundamentalMetrics.map(([label, value]) => (
              <Metric key={label} label={label} value={value} variant="inspector" />
            ))}
          </div>
        ) : (
          <div className="empty-state">
            {state.error ||
              (state.loading ? 'Loading fundamental metrics…' : 'No fundamental data available.')}
          </div>
        )}
      </section>

      <footer className="footer">
        General trading and tax information only — not financial, tax, or legal advice.
      </footer>
    </>
  );
}
