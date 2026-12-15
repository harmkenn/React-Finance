import { useEffect, useState } from 'react';
import { money, number } from '../utils/format';

const MARKET_STATE_LABELS = {
  PRE: 'Premarket',
  PREPRE: 'Premarket',
  REGULAR: 'Regular',
  POST: 'After-hours',
  POSTPOST: 'After-hours',
  CLOSED: 'Closed',
};

export function OrderBook({ ticker, refresh, pollSeconds = 5 }) {
  const [live, setLive] = useState(true);
  const [state, setState] = useState({
    loading: true,
    refreshing: false,
    data: null,
    error: '',
  });

  useEffect(() => {
    if (!ticker) return;

    let active = true;
    let timerId = null;
    let controller = null;

    const load = async () => {
      if (!active) return;
      controller = new AbortController();
      setState(prev => ({
        ...prev,
        loading: prev.data?.symbol !== ticker,
        refreshing: true,
      }));

      try {
        const url = `/api/orderbook/${encodeURIComponent(ticker)}?_t=${Date.now()}`;
        const response = await fetch(url, {
          signal: controller.signal,
          cache: 'no-store',
        });
        const json = await response.json();
        if (!response.ok) {
          throw new Error(json.error || 'Could not load order book.');
        }
        if (!active) return;
        setState({ loading: false, refreshing: false, data: json, error: '' });
      } catch (error) {
        if (!active || error.name === 'AbortError') return;
        setState(prev => ({
          ...prev,
          loading: false,
          refreshing: false,
          error: error.message,
        }));
      } finally {
        if (active && live) {
          timerId = setTimeout(load, Math.max(3, pollSeconds) * 1000);
        }
      }
    };

    load();

    return () => {
      active = false;
      if (timerId) clearTimeout(timerId);
      if (controller) controller.abort();
    };
  }, [ticker, refresh, live, pollSeconds]);

  const book = state.data;
  const bids = book?.bids || [];
  const asks = book?.asks || [];
  const levelCount = Math.max(bids.length, asks.length);

  const totalBidSize = bids.reduce((sum, row) => sum + (row.size || 0), 0);
  const totalAskSize = asks.reduce((sum, row) => sum + (row.size || 0), 0);
  const totalDepth = totalBidSize + totalAskSize;
  const bidShare = totalDepth > 0 ? (totalBidSize / totalDepth) * 100 : 50;
  const askShare = 100 - bidShare;

  const maxRowSize = Math.max(
    1,
    ...bids.map(row => row.size || 0),
    ...asks.map(row => row.size || 0),
  );

  const marketLabel = MARKET_STATE_LABELS[book?.marketState] || book?.marketState || '—';
  const spreadText =
    book && Number.isFinite(book.spread)
      ? `${money(book.spread)}${Number.isFinite(book.spreadPct) ? ` (${book.spreadPct.toFixed(2)}%)` : ''}`
      : '—';

  return (
    <section className="surface orderbook-panel">
      <div className="orderbook-header">
        <div className="chart-heading">
          <h3>Order Book · {ticker}</h3>
          <span className={`orderbook-badge level-${book?.level || 1}`}>
            {book?.level >= 2 ? `Level ${book.level}` : 'Level 1'}
          </span>
          {book?.marketState && (
            <span className="orderbook-state">{marketLabel}</span>
          )}
        </div>

        <div className="orderbook-meta">
          <span className="section-caption">
            {book?.updatedAt
              ? `Updated ${new Date(book.updatedAt).toLocaleTimeString()}${state.refreshing ? ' · …' : ''}`
              : state.loading
                ? 'Loading quotes…'
                : 'Live quotes'}
          </span>
          <label className="orderbook-live-toggle">
            <input
              type="checkbox"
              checked={live}
              onChange={event => setLive(event.target.checked)}
            />
            Auto ({pollSeconds}s)
          </label>
        </div>
      </div>

      {state.error && <div className="status-message">{state.error}</div>}

      <div className="orderbook-summary">
        <div className="orderbook-stat">
          <span className="orderbook-stat-label">Best Bid</span>
          <span className="orderbook-stat-value positive">
            {bids[0] ? `${money(bids[0].price)} × ${number(bids[0].size)}` : '—'}
          </span>
        </div>
        <div className="orderbook-stat">
          <span className="orderbook-stat-label">Spread</span>
          <span className="orderbook-stat-value">{spreadText}</span>
        </div>
        <div className="orderbook-stat">
          <span className="orderbook-stat-label">Midpoint</span>
          <span className="orderbook-stat-value">{money(book?.midPrice)}</span>
        </div>
        <div className="orderbook-stat">
          <span className="orderbook-stat-label">Best Ask</span>
          <span className="orderbook-stat-value negative">
            {asks[0] ? `${money(asks[0].price)} × ${number(asks[0].size)}` : '—'}
          </span>
        </div>
        <div className="orderbook-stat">
          <span className="orderbook-stat-label">Last / Ext</span>
          <span className="orderbook-stat-value">{money(book?.lastPrice)}</span>
        </div>
      </div>

      {totalDepth > 0 && (
        <div className="orderbook-imbalance">
          <div className="orderbook-imbalance-labels">
            <span className="positive">
              Bids {bidShare.toFixed(0)}% ({number(totalBidSize)})
            </span>
            <span className="negative">
              Asks {askShare.toFixed(0)}% ({number(totalAskSize)})
            </span>
          </div>
          <div className="orderbook-imbalance-bar">
            <div className="orderbook-imbalance-bid" style={{ width: `${bidShare}%` }} />
            <div className="orderbook-imbalance-ask" style={{ width: `${askShare}%` }} />
          </div>
        </div>
      )}

      {levelCount > 0 ? (
        <div className="orderbook-ladder">
          <div className="orderbook-side">
            <div className="orderbook-col-head">
              <span>Venue</span>
              <span className="align-right">Size</span>
              <span className="align-right">Bid</span>
            </div>
            {Array.from({ length: levelCount }, (_, idx) => {
              const row = bids[idx];
              const fillPct = row ? Math.min(100, ((row.size || 0) / maxRowSize) * 100) : 0;
              return (
                <div key={`bid-${idx}`} className="orderbook-row bid">
                  <div className="orderbook-depth-bar bid" style={{ width: `${fillPct}%` }} />
                  <span className="orderbook-venue">{row?.exchange || '—'}</span>
                  <span className="align-right">{row ? number(row.size) : '—'}</span>
                  <span className="align-right orderbook-price positive">
                    {row ? money(row.price) : '—'}
                  </span>
                </div>
              );
            })}
          </div>

          <div className="orderbook-side">
            <div className="orderbook-col-head">
              <span>Ask</span>
              <span className="align-right">Size</span>
              <span className="align-right">Venue</span>
            </div>
            {Array.from({ length: levelCount }, (_, idx) => {
              const row = asks[idx];
              const fillPct = row ? Math.min(100, ((row.size || 0) / maxRowSize) * 100) : 0;
              return (
                <div key={`ask-${idx}`} className="orderbook-row ask">
                  <div className="orderbook-depth-bar ask" style={{ width: `${fillPct}%` }} />
                  <span className="orderbook-price negative">
                    {row ? money(row.price) : '—'}
                  </span>
                  <span className="align-right">{row ? number(row.size) : '—'}</span>
                  <span className="align-right orderbook-venue">{row?.exchange || '—'}</span>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="empty-state">
          {state.loading
            ? `Loading order book for ${ticker}…`
            : 'No active bid/ask quotes available right now (index or closed session).'}
        </div>
      )}

      {(!book || book.level < 2) && (
        <div className="orderbook-footnote">
          Showing Level 1 top-of-book ({book?.provider || 'Yahoo Finance'}). Ready for Level 2:
          wire a multi-level feed (e.g., Databento or IBKR) into <code>fetchOrderBook()</code> in{' '}
          <code>server.js</code> to populate full depth levels automatically.
        </div>
      )}
    </section>
  );
}
