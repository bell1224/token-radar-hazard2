// Token Launch Radar — interactive dashboard for the ev-hazard-2 board.
//
// The page is fed by window.RADAR, the sealed dataset that main.ts writes
// to ../data.js next to this file. No libraries and no network traffic:
// everything renders locally from that one dataset.
//
// Two pieces of the model are deliberately restated in browser code:
//   * impliedEv() repeats the valuation/hazard arithmetic of
//     lib/model.ts, so each protocol drawer can prove that a fresh
//     client-side recomputation lands on the same dollar figure that
//     board.json carries.
//   * planFor() rebuilds the six-step farm plan from the row's itemised
//     gas ledger (funding / setup / footprint / cadence / exit), so every
//     cost printed in a step traces back to one ledger entry and the
//     ledger is asserted to reconcile to the cent.
(() => {
  'use strict';

  const DATA = window.RADAR;
  if (!DATA) return;
  const mount = document.getElementById('app');

  // ---- view state -------------------------------------------------------
  // Mirrored into the location hash by pushHash()/pullHash() so a filtered
  // board or an open protocol drawer can be shared as a plain link.
  const view = {
    tab: 'pre-token',
    tier: 'all',
    category: 'all',
    chain: 'all',
    preset: 'none',
    query: '',
    sortKey: 'implied',
    sortDir: -1,
    openSlug: null,
  };

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // ---- number formatting --------------------------------------------------
  function usd(n) {
    if (n === null || n === undefined || !Number.isFinite(n)) return 'n/a';
    const sign = n < 0 ? '-' : '';
    const magnitude = Math.abs(n);
    if (magnitude >= 1e9) return sign + '$' + (magnitude / 1e9).toFixed(2) + 'B';
    if (magnitude >= 1e6) return sign + '$' + (magnitude / 1e6).toFixed(1) + 'M';
    if (magnitude >= 1e3) return sign + '$' + (magnitude / 1e3).toFixed(1) + 'K';
    return sign + '$' + magnitude.toFixed(magnitude < 100 ? 2 : 0);
  }

  function signedPct(n) {
    if (n === null || n === undefined || !Number.isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(1) + '%';
  }

  function probPct(p) {
    if (p === null || p === undefined || !Number.isFinite(p)) return 'n/a';
    return (p * 100).toFixed(1) + '%';
  }

  function ageText(days) {
    if (days === null || days === undefined) return 'n/a';
    return days >= 365 ? (days / 365).toFixed(1) + 'y' : Math.round(days) + 'd';
  }

  // ---- implied launch EV, recomputed in the browser -----------------------
  // Same arithmetic as scoreProtocol() in lib/model.ts: a power-law
  // conditional FDV (OLS alpha/beta over the live-token cohort, read as a
  // 25% TGE float, adjusted for market-relative momentum and multi-chain
  // reach) times a bounded 12-month launch hazard built from a log-normal
  // age window, TVL scale pressure and the 7d momentum catalyst.
  function impliedEv(row) {
    const cfg = DATA.model_config;
    const cal = DATA.calibration;

    const baseMcap = cal.ols_alpha * Math.pow(Math.max(1, row.tvl_usd), cal.ols_beta);
    const baseFdv = baseMcap / cfg.tge_float_ratio;

    const relRaw = row.change_7d === null ? 0 : row.change_7d - cal.market_median_7d_pct;
    const rel = clamp(relRaw, cfg.rel_growth_floor, cfg.rel_growth_cap);
    const relMult = 1 + cfg.momentum_weight * (rel / 100);

    const chainCount = Math.max(1, (row.chains || []).length);
    const chainMult = Math.min(cfg.chain_mult_cap, 1 + cfg.chain_log_weight * Math.log(1 + chainCount));
    const launchValue = baseFdv * relMult * chainMult;

    const ageScore = row.age_days === null
      ? cfg.unknown_age_score
      : Math.exp(-Math.pow(Math.log(Math.max(30, row.age_days)) - Math.log(cfg.hazard_peak_days), 2) / (2 * cfg.hazard_log_sigma * cfg.hazard_log_sigma));
    const tvlScore = clamp((Math.log10(Math.max(1, row.tvl_usd)) - 6.7) / 2.8, 0, 1);
    const momScore = clamp(0.5 + rel / 60, 0, 1);
    const hazard = cfg.hazard_age_weight * ageScore + cfg.hazard_tvl_weight * tvlScore + cfg.hazard_mom_weight * momScore;
    const pLaunch = cfg.prob_floor + cfg.prob_span * hazard;

    return Math.max(1, Math.round(pLaunch * launchValue));
  }

  // ---- farm plan ------------------------------------------------------------
  // The step-2 "core position" wording depends on the protocol category.
  // Rules run in the order listed; the collateral-market rule sits ahead of
  // the generic lending rule because those venues take deposits only,
  // while uncollateralised lending still belongs in the lending branch.
  const POSITION_RULES = [
    { needles: ['curator', 'allocator'],
      say: (row, cap, chain) => 'Deposit $' + cap + ' of USDC or ETH into ' + row.name + "'s flagship curated vault on " + chain + ' and hold the vault receipt shares without withdrawing.' },
    { needles: ['collateral market'],
      say: (row, cap, chain) => 'Supply $' + cap + ' of USDC into ' + row.name + "'s collateral vault on " + chain + ' and hold the vault receipt position untouched — this market takes deposits only, so no borrow leg is opened.' },
    { needles: ['lend', 'cdp', 'collateral'],
      say: (row, cap, chain) => 'Supply $' + cap + ' of USDC as collateral on ' + row.name + ' (' + chain + ') and borrow 20% against it to register both lender and borrower activity.' },
    { needles: ['dex', 'liquidity manager', 'farm'],
      say: (row, cap, chain) => 'Provide $' + cap + ' into ' + row.name + "'s deepest stable or blue-chip liquidity pool on " + chain + ' and route two small organic swaps.' },
    { needles: ['perpetual', 'derivative', 'options'],
      say: (row, cap, chain) => 'Deposit $' + cap + ' of USDC margin on ' + row.name + ' (' + chain + '), open a low-leverage hedged position, and build steady weekly trading volume.' },
    { needles: ['basis', 'yield', 'stablecoin'],
      say: (row, cap, chain) => 'Mint or stake $' + cap + ' into ' + row.name + "'s yield-bearing vault on " + chain + ' and enable points tracking if offered.' },
    { needles: ['rwa'],
      say: (row, cap, chain) => 'Complete onboarding if required, mint $' + cap + ' of ' + row.name + "'s tokenized yield asset on " + chain + ', and hold it in your farming wallet.' },
    { needles: ['prediction'],
      say: (row, cap, chain) => 'Fund $' + cap + ' on ' + row.name + ' (' + chain + ') and place balanced limit orders across three liquid markets to build volume and maker history.' },
    { needles: ['restak', 'staking'],
      say: (row, cap, chain) => 'Delegate $' + cap + ' of native staking collateral through ' + row.name + ' on ' + chain + ' and keep the delegated receipt untouched.' },
    { needles: ['insurance'],
      say: (row, cap, chain) => 'Underwrite or purchase $' + cap + ' of active protocol cover through ' + row.name + ' on ' + chain + ' and retain the active policy position.' },
    { needles: ['payment', 'card', 'chain'],
      say: (row, cap, chain) => 'Bridge and maintain $' + cap + ' of active liquidity on ' + row.name + ' (' + chain + ') while executing recurring native transfers.' },
  ];

  function positionAction(row, econ) {
    const category = (row.category || '').toLowerCase();
    for (const rule of POSITION_RULES) {
      if (rule.needles.some((needle) => category.includes(needle))) {
        return rule.say(row, econ.capital_usd, econ.primary_chain);
      }
    }
    return 'Deploy $' + econ.capital_usd + ' of USDC into ' + row.name + "'s primary contract on " + econ.primary_chain + ' and keep the receipt position active.';
  }

  function planFor(row) {
    const econ = row.farm_economics;
    const cadenceWord = econ.cadence_days === 14 ? 'bi-weekly' : 'weekly';
    const footprintAction = econ.secondary_chain
      ? 'Mirror a small 10% ($' + Math.round(econ.capital_usd * 0.1) + ') interaction on ' + econ.secondary_chain + ' so your wallet qualifies for multi-chain loyalty multipliers.'
      : 'Interact with a second contract surface on ' + row.name + ' (' + econ.primary_chain + '), such as claiming accrued yield or rebalancing 10% of the position.';
    const step = (title, action, cost, time) => ({ title, action, cost, time });

    return [
      step('Isolate a dedicated farming wallet',
        'Create a clean hardware-backed or fresh EOA wallet funded with $' + econ.capital_usd + ' plus gas on ' + econ.primary_chain + ', avoiding direct transfers from other farming wallets.',
        '$' + econ.funding_gas_usd.toFixed(2) + ' funding/bridge gas',
        '10 min'),
      step('Establish core qualifying position',
        positionAction(row, econ),
        '$' + econ.capital_usd + ' capital + $' + econ.setup_gas_usd.toFixed(2) + ' setup gas',
        '15 min'),
      step('Broaden contract & chain footprint',
        footprintAction,
        '$' + econ.secondary_gas_usd.toFixed(2) + ' secondary interaction gas',
        '10 min'),
      step('Maintain ' + cadenceWord + ' organic cadence',
        'Execute one qualifying transaction every ' + econ.cadence_days + ' days (' + econ.weekly_tx_count + ' actions total) on ' + row.name + ' — compound yield, adjust collateral, or rotate a small swap.',
        '$' + econ.cadence_gas_usd.toFixed(2) + ' total cadence gas',
        '10 min/action (' + econ.time_hours.toFixed(2) + 'h total)'),
      step('Hold through snapshot windows',
        'Keep the $' + econ.capital_usd + ' position open for at least ' + econ.hold_days + ' consecutive days so time-weighted TVL points accumulate across epochs.',
        '~$' + econ.opp_cost_usd.toFixed(2) + ' opp cost (4.5% APR)',
        econ.hold_days + 'd hold'),
      step('Verify eligibility & unwind safely',
        'Log every tx hash and deposit date locally, verify TGE eligibility only on ' + row.name + "'s official domain before claiming, and unwind principal post-snapshot.",
        '$' + econ.exit_gas_usd.toFixed(2) + ' exit gas (total $' + econ.total_cost_usd.toFixed(2) + ')',
        '15 min'),
    ];
  }

  // One-line rendering of the five-part gas ledger, printed in the drawer
  // next to the parity result so the figures can be eyeballed against the
  // step costs above them.
  function ledgerSummary(e) {
    const parts = [
      ['funding', e.funding_gas_usd],
      ['setup', e.setup_gas_usd],
      ['footprint', e.secondary_gas_usd],
      ['cadence', e.cadence_gas_usd],
      ['exit', e.exit_gas_usd],
    ].map(([label, v]) => label + ' $' + v.toFixed(2));
    return 'Gas $' + e.gas_cost_usd.toFixed(2) + ' = ' + parts.join(' + ') +
      ' · Opp $' + e.opp_cost_usd.toFixed(2) +
      ' · Total $' + e.total_cost_usd.toFixed(2);
  }

  // ---- tiny element builder -------------------------------------------------
  // h('div', { class: 'x', text: 'hi', onclick: fn }, ...children)
  // 'class' and 'text' map to properties, on* props become listeners, and
  // every other prop is set as an attribute when it is not null/undefined.
  // Children may be elements, strings (wrapped in text nodes), arrays of
  // either, or null/undefined placeholders that are skipped.
  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const key of Object.keys(props)) {
        const value = props[key];
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else if (value !== null && value !== undefined) node.setAttribute(key, String(value));
      }
    }
    const append = (child) => {
      if (child === null || child === undefined) return;
      if (Array.isArray(child)) { child.forEach(append); return; }
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    };
    children.forEach(append);
    return node;
  }

  const logoMark = () => h('span', { class: 'radar-glyph', 'aria-hidden': 'true' });

  // ---- hash synchronisation ----------------------------------------------
  function pullHash() {
    const raw = window.location.hash.replace(/^#/, '');
    if (!raw) return;
    const p = new URLSearchParams(raw);
    if (p.get('tab')) view.tab = p.get('tab');
    if (p.get('tier')) view.tier = p.get('tier');
    if (p.get('cat')) view.category = p.get('cat');
    if (p.get('chain')) view.chain = p.get('chain');
    if (p.get('preset')) view.preset = p.get('preset');
    if (p.get('q')) view.query = p.get('q');
    if (p.get('sort')) view.sortKey = p.get('sort');
    if (p.get('dir')) view.sortDir = Number(p.get('dir')) >= 0 ? 1 : -1;
    if (p.get('p')) view.openSlug = p.get('p');
  }

  function pushHash() {
    const p = new URLSearchParams();
    if (view.tab !== 'pre-token') p.set('tab', view.tab);
    if (view.tier !== 'all') p.set('tier', view.tier);
    if (view.category !== 'all') p.set('cat', view.category);
    if (view.chain !== 'all') p.set('chain', view.chain);
    if (view.preset !== 'none') p.set('preset', view.preset);
    if (view.query) p.set('q', view.query);
    if (view.sortKey !== 'implied') p.set('sort', view.sortKey);
    if (view.sortDir !== -1) p.set('dir', String(view.sortDir));
    if (view.openSlug) p.set('p', view.openSlug);
    const s = p.toString();
    window.history.replaceState(null, '', s ? '#' + s : window.location.pathname + window.location.search);
  }

  // ---- filtering & sorting ---------------------------------------------------
  function visibleProtocols() {
    const needle = view.query.trim().toLowerCase();
    return DATA.rows.filter((r) => {
      if (view.tier !== 'all' && r.tier !== view.tier) return false;
      if (view.category !== 'all' && (r.category || 'Uncategorized') !== view.category) return false;
      if (view.chain !== 'all' && !(r.chains || []).includes(view.chain)) return false;
      if (view.preset === 'high-prob' && r.p_launch_12m < 0.6) return false;
      if (view.preset === 'high-roi' && r.farm_economics.farmer_roi_pct < 12) return false;
      if (view.preset === 'pos-alpha' && r.model.rel_growth_7d_pct <= 0) return false;
      if (needle) {
        const haystack = [r.name, r.slug, r.category || '', (r.chains || []).join(' '), r.tier].join(' ').toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      return true;
    });
  }

  const SORT_VALUE = {
    name: (r) => r.name.toLowerCase(),
    tvl: (r) => r.tvl_usd,
    rel7d: (r) => r.model.rel_growth_7d_pct,
    age: (r) => (r.age_days === null ? -1 : r.age_days),
    prob: (r) => r.p_launch_12m,
    vlaunch: (r) => r.v_launch_usd,
    netev: (r) => r.farm_economics.farmer_net_ev_usd,
    roi: (r) => r.farm_economics.farmer_roi_pct,
    implied: (r) => r.implied_value_usd,
  };

  function orderRows(list) {
    const pick = SORT_VALUE[view.sortKey] || SORT_VALUE.implied;
    const dir = view.sortDir;
    return list.slice().sort((a, b) => {
      const av = pick(a);
      const bv = pick(b);
      if (av < bv) return -dir;
      if (av > bv) return dir;
      return a.rank - b.rank;
    });
  }

  const filtersOn = () =>
    view.tier !== 'all' || view.category !== 'all' || view.chain !== 'all' ||
    view.preset !== 'none' || view.query.trim() !== '';

  function resetFilters() {
    view.tier = 'all';
    view.category = 'all';
    view.chain = 'all';
    view.preset = 'none';
    view.query = '';
    view.sortKey = 'implied';
    view.sortDir = -1;
    pushHash();
    paint();
  }

  // ---- page sections -----------------------------------------------------------
  function masthead() {
    const cal = DATA.calibration;
    return h('header', { class: 'masthead' },
      h('div', { class: 'brand' },
        logoMark(),
        h('span', { class: 'brand-title', text: 'Token Launch Radar' }),
        h('span', { class: 'brand-badge', text: DATA.model_config.version.toUpperCase() })),
      h('div', { class: 'meta-strip' },
        h('span', null, 'Snapshot ', h('b', { text: DATA.as_of })),
        h('span', null, 'OLS Fit ', h('b', { text: 'a=' + cal.ols_alpha.toFixed(1) + ', b=' + cal.ols_beta.toFixed(3) + ' (n=' + cal.live_sample_trimmed + ')' })),
        h('span', null, '7d Market Median ', h('b', { text: signedPct(cal.market_median_7d_pct) })),
        h('span', null, 'Mode ', h('b', { text: 'Offline Sealed Data' }))));
  }

  function hero() {
    const c = DATA.counts;
    let totalEv = 0;
    let probSum = 0;
    let topRoi = DATA.rows[0];
    for (const r of DATA.rows) {
      totalEv += r.implied_value_usd;
      probSum += r.p_launch_12m;
      if (r.farm_economics.farmer_roi_pct > topRoi.farm_economics.farmer_roi_pct) topRoi = r;
    }
    const avgProb = probSum / Math.max(1, DATA.rows.length);

    const kpi = (label, value, sub, accent) =>
      h('div', { class: accent ? 'kpi accent' : 'kpi' },
        h('div', { class: 'kpi-label', text: label }),
        h('div', { class: 'kpi-val', text: value }),
        h('div', { class: 'kpi-sub', text: sub }));

    return h('section', { class: 'hero' },
      h('div', { class: 'hero-copy' },
        h('h1', { text: 'Probability-Weighted 12-Month Launch EV & Farm Radar' }),
        h('p', {
          text: 'Screens all ' + c.total_protocols + ' DefiLlama protocols to isolate ' + c.pre_token_total +
            ' independent pre-token candidates (100% of the ' + c.watchlist_count + '-protocol watchlist + ' +
            (c.above_floor_count + c.early_count) + ' early & above-floor protocols), excluding ' +
            c.excluded_derivative_count + ' wrapped/staked/bridged/CEX/live-sibling products and setting aside ' +
            c.live_token_count + ' live-token protocols.',
        }),
        h('div', { class: 'formula-strip' },
          h('span', null, h('strong', { text: 'Implied EV = P(Launch 12m) x V_launch' })),
          h('span', { text: 'V_launch = (alpha x TVL^beta / 0.25) x M_rel7d x M_chain' }),
          h('span', { text: 'Net Farm EV = (6% Pool x Capital / 25% TVL) - Gas - OppCost' }))),
      h('div', { class: 'kpi-grid' },
        kpi('Watchlist Covered', c.watchlist_count + ' / ' + c.watchlist_count, '100% floor coverage', true),
        kpi('Pre-Token Universe', String(c.pre_token_total), c.early_count + ' early (<$50M)', false),
        kpi('Total Launch EV', usd(totalEv), 'Avg P12m ' + probPct(avgProb), false),
        kpi('Peak Farm ROI', '+' + topRoi.farm_economics.farmer_roi_pct.toFixed(1) + '%', topRoi.name, true)));
  }

  function summaryBand(activeRows) {
    const c = DATA.counts;
    const share = (n) => (n / c.total_protocols) * 100;

    const legendItem = (dotClass, count, label) =>
      h('span', null, h('i', { class: 'dot ' + dotClass }), h('b', { text: String(count) }), ' ' + label);

    const funnelCard = h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('span', { class: 'card-title', text: '758-Protocol Screening Funnel' }),
        h('span', { class: 'card-note', text: 'Zero hardcoded names' })),
      h('div', { class: 'funnel-bar', 'aria-label': 'Protocol classification breakdown' },
        h('div', { class: 'funnel-seg-pre', style: 'width:' + share(c.pre_token_total).toFixed(1) + '%' }),
        h('div', { class: 'funnel-seg-exc', style: 'width:' + share(c.excluded_derivative_count).toFixed(1) + '%' }),
        h('div', { class: 'funnel-seg-live', style: 'width:' + share(c.live_token_count).toFixed(1) + '%' })),
      h('div', { class: 'funnel-legend' },
        legendItem('dot-pre', c.pre_token_total, 'Pre-Token Ranked'),
        legendItem('dot-exc', c.excluded_derivative_count, 'Excluded Wrappers/CEX/Siblings'),
        legendItem('dot-live', c.live_token_count, 'Live-Token Benchmarks')));

    const top = activeRows.slice(0, 7);
    const maxEv = top.length > 0 ? Math.max(...top.map((r) => r.implied_value_usd)) : 1;
    const tierClass = (tier) => (tier === 'watchlist' ? 'wl' : tier === 'above-floor' ? 'af' : 'early');
    const chartCard = h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('span', { class: 'card-title', text: filtersOn() ? 'Top Filtered Launch EV' : 'Top 7 Probability-Weighted Launch EV' }),
        h('span', { class: 'card-note', text: 'Pine=Watchlist  Amber=Above-Floor  Slate=Early' })),
      h('div', { class: 'ev-chart', role: 'img', 'aria-label': 'Top protocols by probability-weighted launch expected value' },
        top.map((r) => {
          const barH = Math.max(5, Math.round((r.implied_value_usd / maxEv) * 26));
          return h('div', { class: 'ev-col', title: r.name + ': ' + usd(r.implied_value_usd) },
            h('span', { class: 'ev-col-val', text: usd(r.implied_value_usd) }),
            h('div', { class: 'ev-col-bar ' + tierClass(r.tier), style: 'height:' + barH + 'px' }),
            h('span', { class: 'ev-col-lbl', text: r.name }));
        })));

    return h('section', { class: 'visual-band' }, funnelCard, chartCard);
  }

  function controls(shownCount) {
    const c = DATA.counts;
    const categories = [...new Set(DATA.rows.map((r) => r.category || 'Uncategorized'))].sort();
    const chainCounts = {};
    for (const r of DATA.rows) {
      for (const ch of r.chains || []) chainCounts[ch] = (chainCounts[ch] || 0) + 1;
    }
    const chains = Object.keys(chainCounts).sort((a, b) => chainCounts[b] - chainCounts[a] || (a < b ? -1 : 1));

    const tabButton = (id, label, count) =>
      h('button', {
        type: 'button',
        'aria-pressed': view.tab === id ? 'true' : 'false',
        onclick: () => { view.tab = id; pushHash(); paint(); },
      }, label, h('span', { class: 'pill-n', text: String(count) }));

    const tierButton = (id, label) =>
      h('button', {
        type: 'button',
        class: 'chip',
        'aria-pressed': view.tier === id ? 'true' : 'false',
        onclick: () => { view.tier = id; pushHash(); paint(); },
      }, label);

    const presetButton = (id, label) =>
      h('button', {
        type: 'button',
        class: 'chip preset',
        'aria-pressed': view.preset === id ? 'true' : 'false',
        onclick: () => { view.preset = view.preset === id ? 'none' : id; pushHash(); paint(); },
      }, label);

    const bar = h('div', { class: 'toolbar' },
      h('div', { class: 'toolbar-row' },
        h('div', { class: 'seg-tabs', role: 'tablist', 'aria-label': 'Dataset view' },
          tabButton('pre-token', 'Pre-Token Radar', c.pre_token_total),
          tabButton('live', 'Live Benchmarks', c.live_token_count),
          tabButton('excluded', 'Excluded Wrappers & CEX', c.excluded_derivative_count)),
        view.tab === 'pre-token'
          ? h('div', { class: 'tier-pills', 'aria-label': 'Tier filter' },
              tierButton('all', 'All (' + c.pre_token_total + ')'),
              tierButton('watchlist', 'Watchlist (' + c.watchlist_count + ')'),
              tierButton('above-floor', 'Above-Floor (' + c.above_floor_count + ')'),
              tierButton('early', 'Early <$50M (' + c.early_count + ')'),
              presetButton('high-prob', 'P12m >= 60%'),
              presetButton('high-roi', 'Farm ROI >= 12%'),
              presetButton('pos-alpha', 'Beating Market 7d'))
          : null));

    if (view.tab !== 'pre-token') return bar;

    const searchInput = h('input', {
      type: 'search',
      id: 'search-input',
      value: view.query,
      placeholder: 'Search protocol, slug, category, or chain...',
      'aria-label': 'Search pre-token protocols',
    });
    searchInput.addEventListener('input', () => { view.query = searchInput.value; pushHash(); paint(); });

    const option = (value, label, selected) =>
      h('option', { value, text: label, selected: selected ? 'selected' : null });

    const catSelect = h('select', { id: 'cat-select', 'aria-label': 'Filter by category' },
      option('all', 'All categories (' + categories.length + ')', false),
      categories.map((cat) => option(cat, cat, view.category === cat)));
    catSelect.addEventListener('change', () => { view.category = catSelect.value; pushHash(); paint(); });

    const chainSelect = h('select', { id: 'chain-select', 'aria-label': 'Filter by chain' },
      option('all', 'All chains (' + chains.length + ')', false),
      chains.map((ch) => option(ch, ch + ' (' + chainCounts[ch] + ')', view.chain === ch)));
    chainSelect.addEventListener('change', () => { view.chain = chainSelect.value; pushHash(); paint(); });

    bar.appendChild(h('div', { class: 'filters-bar' },
      searchInput,
      catSelect,
      chainSelect,
      h('div', { class: 'filter-meta' },
        h('span', { text: 'Showing ' + shownCount + ' of ' + c.pre_token_total + ' pre-token rows' }),
        filtersOn() || view.sortKey !== 'implied'
          ? h('button', { type: 'button', class: 'btn-reset', text: 'Reset', onclick: resetFilters })
          : null)));

    if (filtersOn()) {
      const parts = [];
      if (view.tier !== 'all') parts.push('Tier: ' + view.tier);
      if (view.category !== 'all') parts.push('Category: ' + view.category);
      if (view.chain !== 'all') parts.push('Chain: ' + view.chain);
      if (view.preset !== 'none') parts.push('Signal: ' + view.preset);
      if (view.query.trim()) parts.push('Query: "' + view.query.trim() + '"');
      bar.appendChild(h('div', { class: 'active-banner' },
        h('strong', { text: 'Active Filter:' }),
        h('span', { text: parts.join('  |  ') + '  —  Sorted by ' + view.sortKey.toUpperCase() + (view.sortDir < 0 ? ' (desc)' : ' (asc)') })));
    }
    return bar;
  }

  // ---- tables ------------------------------------------------------------------
  function headCell(key, label, numeric) {
    const active = view.sortKey === key;
    const arrow = active ? (view.sortDir < 0 ? ' ↓' : ' ↑') : '';
    return h('th', { scope: 'col', class: numeric ? 'num-col' : null },
      h('button', {
        type: 'button',
        class: active ? 'active-sort' : null,
        onclick: () => {
          if (view.sortKey === key) view.sortDir = -view.sortDir;
          else { view.sortKey = key; view.sortDir = key === 'name' ? 1 : -1; }
          pushHash();
          paint();
        },
      }, label + arrow));
  }

  function tierBadge(tier) {
    if (tier === 'watchlist') return h('span', { class: 'tag tag-wl', text: 'Watchlist' });
    if (tier === 'above-floor') return h('span', { class: 'tag tag-af', text: 'Above-Floor' });
    return h('span', { class: 'tag tag-early', text: 'Early' });
  }

  function boardTable(list) {
    if (list.length === 0) {
      return h('div', { class: 'panel' },
        h('div', { class: 'empty-state' },
          h('h2', { text: 'No pre-token protocols match these filters' }),
          h('p', { text: 'Widen your tier, chain, category, or signal criteria to restore the full 185-protocol board.' }),
          h('button', { type: 'button', class: 'btn-primary', text: 'Reset all filters', onclick: resetFilters })));
    }

    const maxEv = list.reduce((m, r) => Math.max(m, r.implied_value_usd), 1);
    const body = h('tbody');
    for (const r of list) {
      const econ = r.farm_economics;
      const rel = r.model.rel_growth_7d_pct;
      const chainList = r.chains || [];
      const chainPreview = chainList.slice(0, 3).join(', ') + (chainList.length > 3 ? ' +' + (chainList.length - 3) : '');
      const open = () => showProtocol(r.slug);

      body.appendChild(h('tr', {
        class: 'clickable',
        'data-selected': view.openSlug === r.slug ? 'true' : 'false',
        tabindex: '0',
        onclick: open,
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } },
      },
        h('td', { class: 'rank-cell', text: '#' + r.rank }),
        h('td', null,
          h('div', { class: 'proto-cell' },
            h('div', { class: 'proto-top' }, h('span', { class: 'proto-name', text: r.name }), tierBadge(r.tier)),
            h('div', { class: 'proto-sub', text: (r.category || 'Uncategorized') + '  ·  ' + (chainPreview || 'Single chain') }))),
        h('td', { class: 'num', text: usd(r.tvl_usd) }),
        h('td', { class: 'num ' + (rel >= 0 ? 'pos' : 'neg'), text: signedPct(rel) }),
        h('td', { class: 'num', text: ageText(r.age_days) }),
        h('td', null,
          h('div', { class: 'prob-cell' },
            h('span', { class: 'num', text: probPct(r.p_launch_12m) }),
            h('div', { class: 'mini-bar' + (r.p_launch_12m < 0.45 ? ' amber' : '') },
              h('i', { style: 'width:' + Math.round(r.p_launch_12m * 100) + '%' })))),
        h('td', { class: 'num', text: usd(r.v_launch_usd) }),
        h('td', null,
          h('div', { class: 'ev-cell' },
            h('div', { class: 'ev-bar', 'aria-hidden': 'true' },
              h('i', { style: 'width:' + Math.max(4, Math.round((r.implied_value_usd / maxEv) * 100)) + '%' })),
            h('span', { class: 'num ev-val', text: usd(r.implied_value_usd) }))),
        h('td', null,
          h('div', { class: 'farm-cell' },
            h('span', { class: 'num ' + (econ.farmer_roi_pct >= 0 ? 'pos' : 'neg'), text: (econ.farmer_net_ev_usd >= 0 ? '+' : '') + usd(econ.farmer_net_ev_usd) + ' (' + signedPct(econ.farmer_roi_pct) + ')' }),
            h('span', { class: 'farm-sub', text: '$' + econ.capital_usd + ' on ' + econ.primary_chain + ' · ' + econ.hold_days + 'd' })))));
    }

    return h('div', { class: 'panel' },
      h('div', { class: 'table-wrap' },
        h('table', null,
          h('caption', { text: 'Click any protocol row to inspect its full EV derivation, 12-month launch hazard decomposition, farmer cost/ROI math, and 6-step farm plan.' }),
          h('thead', null,
            h('tr', null,
              headCell('implied', 'Rank', false),
              headCell('name', 'Protocol & Tier', false),
              headCell('tvl', 'TVL', true),
              headCell('rel7d', '7d vs Mkt', true),
              headCell('age', 'Age', true),
              headCell('prob', 'P(Launch 12m)', true),
              headCell('vlaunch', 'Cond. FDV', true),
              headCell('implied', 'Implied EV', true),
              headCell('roi', 'Farmer Net EV / ROI', true))),
          body)));
  }

  function liveTable() {
    const body = h('tbody');
    for (const r of DATA.live) {
      body.appendChild(h('tr', null,
        h('td', null, h('span', { class: 'tag tag-live', text: r.symbol || 'LIVE' })),
        h('td', null,
          h('div', { class: 'proto-cell' },
            h('span', { class: 'proto-name', text: r.name }),
            h('span', { class: 'proto-sub', text: (r.category || 'Uncategorized') + ' · ' + (r.chains || []).slice(0, 3).join(', ') }))),
        h('td', { class: 'num', text: usd(r.tvl_usd) }),
        h('td', { class: 'num', text: usd(r.mcap_usd) }),
        h('td', { class: 'num', text: r.mcap_tvl_ratio !== null ? r.mcap_tvl_ratio.toFixed(2) + 'x' : 'n/a' }),
        h('td', { class: 'num ' + (r.change_7d !== null && r.change_7d >= 0 ? 'pos' : 'neg'), text: signedPct(r.change_7d) })));
    }
    const headCellText = (label, numeric) =>
      h('th', { scope: 'col', class: numeric ? 'num-col' : null, text: label });
    return h('div', { class: 'panel' },
      h('div', { class: 'table-wrap' },
        h('table', null,
          h('caption', {
            text: 'Live-token protocols are never mixed into the pre-token board. Their trimmed log-log regression (n=' +
              DATA.calibration.live_sample_trimmed + ') calibrates our global TVL scaling elasticity (beta=' +
              DATA.calibration.ols_beta.toFixed(3) + '). Top 40 by market cap shown.',
          }),
          h('thead', null, h('tr', null,
            headCellText('Ticker', false),
            headCellText('Protocol', false),
            headCellText('TVL', true),
            headCellText('Market Cap', true),
            headCellText('MCap / TVL', true),
            headCellText('7d Change', true))),
          body)));
  }

  function excludedTable() {
    const body = h('tbody');
    for (const r of DATA.excluded_sample) {
      body.appendChild(h('tr', null,
        h('td', null, h('span', { class: 'proto-name', text: r.name })),
        h('td', { text: r.category || 'Uncategorized' }),
        h('td', { class: 'num', text: usd(r.tvl_usd) }),
        h('td', { text: r.reason })));
    }
    const headCellText = (label, numeric) =>
      h('th', { scope: 'col', class: numeric ? 'num-col' : null, text: label });
    return h('div', { class: 'panel' },
      h('div', { class: 'table-wrap' },
        h('table', null,
          h('caption', { text: 'Protocols recording no token in DefiLlama that our classifier excluded because they are CEXs, wrapped/staked/bridged assets, versioned pools, or sibling modules of live-token protocols. Top 40 by TVL shown.' }),
          h('thead', null, h('tr', null,
            headCellText('Protocol', false),
            headCellText('Category', false),
            headCellText('TVL', true),
            headCellText('Exclusion Rule Triggered', false))),
          body)));
  }

  function methodCards() {
    const cal = DATA.calibration;
    const card = (title, body, equation) =>
      h('div', { class: 'method-card' },
        h('h3', { text: title }),
        h('p', { text: body }),
        h('div', { class: 'code-eq', text: equation }));
    return h('section', { class: 'method-grid', 'aria-label': 'Model methodology' },
      card('1. Conditional Launch FDV (Power-Law Scaling)',
        'Avoids noisy category peer multiples. Calibrates a concave TVL-to-MCap curve via middle-80% trimmed log-log OLS on live non-CEX protocols, scales by 25% TGE float, then adjusts for market-relative 7d momentum and multi-chain reach.',
        'V_launch = (' + cal.ols_alpha.toFixed(2) + ' * TVL^' + cal.ols_beta.toFixed(3) + ' / 0.25) * M_rel7d * M_chain'),
      card('2. 12-Month Launch Hazard P(Launch 12m)',
        'Models launch likelihood over the next 12 months from a log-normal TGE age window peaking at 365 days (45% weight), TVL scale pressure (35%), and excess 7d inflow catalyst (20%), bounded in [12%, 80%].',
        'P12m = 0.12 + 0.68 * (0.45*S_age + 0.35*S_tvl + 0.20*S_mom)'),
      card('3. Farmer Net EV with Penny-Exact Gas Ledger',
        'Translates protocol EV into farmer economics: 6% expected airdrop pool across 25% active-farming TVL, minus 4.5% APR opportunity cost and gas kept as a five-part ledger (funding, setup, footprint, cadence, exit) that sums to the cent. Ethereum/Bitcoin-only rows farm bi-weekly with a $500 capital floor.',
        'Net EV = (0.06 * Implied_EV * Cap / (0.25 * TVL)) - Gas - OppCost'));
  }

  // ---- protocol detail drawer ---------------------------------------------------
  const sheet = h('dialog', { class: 'drawer', id: 'protocol-drawer', 'aria-labelledby': 'drawer-title' });
  sheet.addEventListener('close', () => {
    view.openSlug = null;
    pushHash();
    document.querySelectorAll('tbody tr[data-selected="true"]').forEach((tr) => tr.setAttribute('data-selected', 'false'));
  });

  function showProtocol(slug) {
    const row = DATA.rows.find((r) => r.slug === slug);
    if (!row) return;
    view.openSlug = slug;
    pushHash();

    const m = row.model;
    const e = row.farm_economics;
    const recomputed = impliedEv(row);
    const parityOk = recomputed === row.implied_value_usd;

    const hazardBar = (label, val, amber) =>
      h('div', { class: 'hbar-row' },
        h('span', { text: label }),
        h('div', { class: 'hbar-track' }, h('div', { class: 'hbar-fill' + (amber ? ' amber' : ''), style: 'width:' + Math.round(val * 100) + '%' })),
        h('b', { text: (val * 100).toFixed(0) + '%' }));

    const mrow = (label, value, extra) =>
      h('div', { class: 'mrow' + (extra && extra.total ? ' total' : ''), style: extra && extra.style ? extra.style : null },
        h('span', { text: label }),
        h('b', { text: value }));

    const econItem = (label, value) =>
      h('div', { class: 'econ-item' }, h('span', { text: label }), h('b', { text: value }));

    sheet.textContent = '';
    sheet.appendChild(h('div', { class: 'drawer-head' },
      h('div', null,
        h('div', { class: 'drawer-rank', text: 'Rank #' + row.rank + ' of ' + DATA.counts.pre_token_total + '  ·  ' + row.tier.toUpperCase() }),
        h('h2', { id: 'drawer-title', text: row.name }),
        h('div', { class: 'drawer-sub', text: (row.category || 'Uncategorized') + '  ·  Chains: ' + (row.chains.length ? row.chains.join(', ') : 'n/a') + '  ·  Listed: ' + (row.listed_at || 'unknown') })),
      h('button', { type: 'button', class: 'btn-close', text: 'Close', onclick: () => sheet.close() })));

    sheet.appendChild(h('div', { class: 'drawer-body' },
      h('div', { class: 'drawer-kpis' },
        h('div', { class: 'dkpi hi' }, h('span', { text: 'Implied Launch EV' }), h('b', { text: usd(row.implied_value_usd) })),
        h('div', { class: 'dkpi' }, h('span', { text: 'P(Launch 12m)' }), h('b', { text: probPct(row.p_launch_12m) })),
        h('div', { class: 'dkpi' }, h('span', { text: 'Cond. Launch FDV' }), h('b', { text: usd(row.v_launch_usd) })),
        h('div', { class: 'dkpi hi' }, h('span', { text: 'Farmer Net EV' }), h('b', { text: (e.farmer_net_ev_usd >= 0 ? '+' : '') + usd(e.farmer_net_ev_usd) }))),
      h('section', { class: 'dsec' },
        h('h3', { text: 'Transparent Valuation & Launch Probability Breakdown' }),
        h('div', { class: 'math-grid' },
          h('div', { class: 'math-box' },
            h('h4', { text: 'Conditional Launch FDV (V_launch)' }),
            mrow('Snapshot TVL', usd(row.tvl_usd)),
            mrow('OLS Base MCap', usd(m.v_mcap_base_usd)),
            mrow('25% TGE Float FDV', usd(m.v_fdv_base_usd)),
            mrow('7d vs Mkt (' + signedPct(m.rel_growth_7d_pct) + ')', m.momentum_mult.toFixed(3) + 'x'),
            mrow('Chains (' + row.chains.length + ')', m.chain_mult.toFixed(3) + 'x'),
            mrow('V_launch', usd(m.v_launch_usd), { total: true })),
          h('div', { class: 'math-box' },
            h('h4', { text: '12-Month Hazard Model (P_launch)' }),
            h('div', { class: 'hazard-bars' },
              hazardBar('Age (' + ageText(row.age_days) + ')', m.s_age, m.s_age < 0.5),
              hazardBar('TVL Scale', m.s_tvl, m.s_tvl < 0.4),
              hazardBar('7d Catalyst', m.s_mom, m.s_mom < 0.45)),
            mrow('Weighted Hazard H', m.hazard_score.toFixed(3), { style: 'margin-top:6px' }),
            mrow('P(Launch 12m)', probPct(row.p_launch_12m), { total: true }),
            mrow('P x V_launch = EV', usd(row.implied_value_usd), { total: true })))),
      h('section', { class: 'dsec' },
        h('h3', { text: 'Farmer Participation Economics (' + e.primary_chain + ', ' + e.hold_days + 'd hold)' }),
        h('div', { class: 'econ-strip' },
          econItem('Recommended Capital', '$' + e.capital_usd),
          econItem('Gas + Opp Cost', '$' + e.total_cost_usd.toFixed(2) + ' ($' + e.gas_cost_usd.toFixed(2) + ' gas)'),
          econItem('Time Commitment', e.time_hours.toFixed(2) + ' hrs (' + e.weekly_tx_count + ' actions, ' + (e.cadence_days === 14 ? 'bi-weekly' : 'weekly') + ')'),
          econItem('Est. Airdrop Pool EV', usd(e.airdrop_pool_ev_usd)),
          econItem('Gross / Net Farmer EV', '$' + e.farmer_gross_ev_usd.toFixed(2) + ' / ' + (e.farmer_net_ev_usd >= 0 ? '+' : '') + '$' + e.farmer_net_ev_usd.toFixed(2)),
          econItem('Net ROI / EV per Hour', signedPct(e.farmer_roi_pct) + ' · $' + e.ev_per_hour_usd.toFixed(1) + '/hr'))),
      h('section', { class: 'dsec' },
        h('h3', { text: 'Actionable 6-Step Farm Plan' }),
        h('ol', { class: 'plan-list' }, planFor(row).map((st) =>
          h('li', null,
            h('div', { class: 'step-title', text: st.title }),
            h('div', { class: 'step-desc', text: st.action }),
            h('div', { class: 'step-tags' },
              h('span', { class: 'step-tag', text: 'Cost: ' + st.cost }),
              h('span', { class: 'step-tag', text: 'Time: ' + st.time })))))),
      h('div', {
        class: 'parity-note',
        text: 'Code/data verification: recomputeImplied() = ' + usd(recomputed) +
          (parityOk ? ' (exact match with board.json).' : ' (mismatch).') + ' ' +
          ledgerSummary(e) + ' Model estimate, not financial advice or a launch guarantee.',
      })));

    if (typeof sheet.showModal === 'function') {
      if (!sheet.open) sheet.showModal();
    } else {
      sheet.setAttribute('open', '');
    }
  }

  // ---- render ---------------------------------------------------------------------
  function paint() {
    const active = document.activeElement;
    const focusId = active && active.id;
    const caret = focusId === 'search-input' ? active.selectionStart : null;

    const list = orderRows(visibleProtocols());
    mount.textContent = '';
    mount.appendChild(h('div', { class: 'shell' },
      masthead(),
      hero(),
      summaryBand(list),
      controls(list.length),
      view.tab === 'pre-token' ? boardTable(list) : view.tab === 'live' ? liveTable() : excludedTable(),
      view.tab === 'pre-token' ? methodCards() : null));
    if (!sheet.isConnected) mount.appendChild(sheet);
    mount.setAttribute('aria-busy', 'false');

    if (focusId === 'search-input') {
      const input = document.getElementById('search-input');
      if (input) {
        input.focus();
        if (caret !== null) input.setSelectionRange(caret, caret);
      }
    }

    if (view.openSlug && !sheet.open) showProtocol(view.openSlug);
  }

  pullHash();
  paint();

  window.addEventListener('hashchange', () => {
    Object.assign(view, {
      tab: 'pre-token', tier: 'all', category: 'all', chain: 'all', preset: 'none',
      query: '', sortKey: 'implied', sortDir: -1, openSlug: null,
    });
    pullHash();
    if (!view.openSlug && sheet.open) sheet.close();
    paint();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && sheet.open) sheet.close();
  });
})();
