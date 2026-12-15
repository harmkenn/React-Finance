import { useMemo, useState } from 'react';
import { Chart } from '../components/Chart';
import { DataTable } from '../components/DataTable';
import { Metric } from '../components/Metric';
import { OrderBook } from '../components/OrderBook';
import { TickerSelect } from '../components/TickerSelect';
import { useHistory } from '../hooks/useHistory';
import { money, pct, validRows } from '../utils/format';

const RANGE_STATS_COLUMNS = [
  { key: 'metric', name: 'Metric' },
  { key: 'value', name: 'Value', align: 'right', render: value => money(value) },
];

function maxHigh(slice) {
  if (!slice.length) return NaN;
  return slice.reduce(
    (best, row) => Math.max(best, Number.isFinite(row.high) ? row.high : row.close),
    -Infinity,
  );
}

function minLow(slice) {
  if (!slice.length) return NaN;
  return slice.reduce(
    (best, row) => Math.min(best, Number.isFinite(row.low) ? row.low : row.close),
    Infinity,
  );
}

function avgClose(slice) {
  if (!slice.length) return NaN;
  return slice.reduce((sum, row) => sum + row.close, 0) / slice.length;
}

function DailyRangeStats({ ticker, refresh }) {
  const state = useHistory(ticker, '3mo', '1d', true, refresh);

  const rows = useMemo(() => {
    const daily = validRows(state.data);
    if (!daily.length) return [];

    const week1 = daily.slice(-5);
    const week3 = daily.slice(-15);
    const week5 = daily.slice(-25);

    return [
      { metric: '5 Week High', value: maxHigh(week5) },
      { metric: '3 Week High', value: maxHigh(week3) },
      { metric: '1 Week High', value: maxHigh(week1) },
      { metric: '5 Week Avg', value: avgClose(week5) },
      { metric: '1 Week Low', value: minLow(week1) },
      { metric: '3 Week Low', value: minLow(week3) },
      { metric: '5 Week Low', value: minLow(week5) },
    ];
  }, [state.data]);

  return (
    <DataTable
      rows={rows}
      columns={RANGE_STATS_COLUMNS}
      empty={
        state.error ||
        (state.loading ? 'Loading daily statistics…' : 'No three-month daily statistics available.')
      }
    />
  );
}

export function IntradayView({
  ticker,
  tickers,
  onTickerChange,
  refresh,
  onRefresh,
  compact = false,
}) {
  const [range, setRange] = useState('5d');
  const state = useHistory(ticker, range, '5m', true, refresh);
  const rows = useMemo(() => validRows(state.data), [state.data]);

  const last = rows.at(-1);
  const first = rows[0];
  const high = rows.length ? Math.max(...rows.map(row => row.high || row.close)) : NaN;
  const low = rows.length ? Math.min(...rows.map(row => row.low || row.close)) : NaN;
  const move = first && last ? (last.close / first.close - 1) * 100 : NaN;

  return (
    <>
      {!compact && (
        <>
          <div className="section-header">
            <div>
              <h2>Intraday Tape</h2>
              <p className="intro-copy">
                Track regular, pre-market, and after-hours price action in one view.
              </p>
            </div>
          </div>

          <div className="intraday-controls">
            <label className="intraday-ticker">
              <span className="sr-only">Ticker</span>
              <TickerSelect value={ticker} tickers={tickers} onChange={onTickerChange} />
            </label>

            <div className="intraday-range-control">
              <span className="intraday-range-label">Range</span>
              <select value={range} onChange={event => setRange(event.target.value)}>
                <option value="1d">24 hours</option>
                <option value="5d">5 days</option>
                <option value="10d">10 days</option>
                <option value="1mo">1 month</option>
              </select>
            </div>

            <button type="button" className="add-button" onClick={onRefresh}>
              Refresh chart
            </button>
          </div>
        </>
      )}

      {compact && (
        <div className="chart-heading compact-heading">
          <h3>Intraday tape · {ticker}</h3>
        </div>
      )}

      <div className="status-message">
        {state.error ||
          (state.loading
            ? 'Loading intraday prices…'
            : `Showing ${rows.length} five-minute price points`)}
      </div>

      <div className="intraday-grid">
        <Metric label="Latest price" value={money(last?.close)} />
        <Metric
          label="Session change"
          value={pct(move)}
          tone={Number.isFinite(move) ? (move >= 0 ? 'positive' : 'negative') : ''}
        />
        <Metric label="Session high" value={money(high)} />
        <Metric label="Session low" value={money(low)} />
      </div>

      <div className="intraday-top-grid">
        <section className="surface intraday-stats">
          <div className="chart-heading">
            <h3>Daily range statistics</h3>
            <span className="section-caption">3 months of daily closes</span>
          </div>
          <DailyRangeStats ticker={ticker} refresh={refresh} />
        </section>

        <section className="surface intraday-chart">
          <Chart
            rows={rows}
            title={`${ticker} intraday price · 5m`}
            mode="line"
            shadeExtendedHours
          />
        </section>
      </div>

      <OrderBook ticker={ticker} refresh={refresh} />
    </>
  );
}
