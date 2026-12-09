(function () {
  'use strict';

  const radar = window.RADAR;
  if (!radar || !Array.isArray(radar.rows)) {
    document.body.innerHTML = '<p style="padding:24px;color:#eaf2fb;font-family:monospace">Missing data.js payload (window.RADAR).</p>';
    return;
  }

  const state = {
    query: '',
    category: 'all',
    chain: 'all',
    tier: 'all',
    sort: 'implied_value_usd',
    selectedSlug: null,
    checkedSteps: Object.create(null),
  };

  const $ = (id) => document.getElementById(id);
  const els = {
    asOf: $('meta-asof'),
    kpiTracked: $('kpi-tracked'),
    kpiWatchlist: $('kpi-watchlist'),
    kpiEarly: $('kpi-early'),
    kpiBoard: $('kpi-board'),
    methodFormula: $('method-formula'),
    methodNote: $('method-note'),
    peerRibbon: $('peer-ribbon'),
    searchInput: $('search-input'),
    categorySelect: $('category-select'),
    chainSelect: $('chain-select'),
    tierToggle: $('tier-toggle'),
    sortSelect: $('sort-select'),
    resultCount: $('result-count'),
    resetBtn: $('reset-btn'),
    activeFilterBar: $('active-filter-bar'),
    podiumGrid: $('podium-grid'),
    boardTbody: $('board-tbody'),
    emptyState: $('empty-state'),
    catSummaryPanel: $('cat-summary-panel'),
    detailDrawer: $('detail-drawer'),
    drawerContent: $('drawer-content'),
  };

  const rowBySlug = Object.create(null);
  for (const r of radar.rows) rowBySlug[r.slug] = r;

  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const gaugePct = (v, lo, hi) => clamp(((v - lo) / (hi - lo)) * 100, 3, 100).toFixed(1);
  const fmtExactUsd = (n) => '$' + Math.round(n).toLocaleString('en-US');

  function fmtUsd(n) {
    if (!Number.isFinite(n)) return '—';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(0) + 'K';
    return '$' + Math.round(n).toLocaleString('en-US');
  }

  function fmtDelta(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return { text: 'n/a', cls: 'delta-flat' };
    const sign = v > 0 ? '+' : '';
    const text = Math.abs(v) >= 100 ? sign + Math.round(v) + '%' : sign + v.toFixed(1) + '%';
    return { text, cls: v > 0.05 ? 'delta-pos' : v < -0.05 ? 'delta-neg' : 'delta-flat' };
  }

  function fmtChains(chains) {
    if (!chains || chains.length === 0) return '—';
    return chains.length <= 3 ? chains.join(' · ') : chains.slice(0, 3).join(' · ') + ' +' + (chains.length - 3);
  }

  function initHeaderAndMethod() {
    const { meta: m, model: mod } = radar;
    els.asOf.textContent = 'AS OF ' + m.as_of;
    els.kpiTracked.textContent = String(m.total_tracked);
    els.kpiWatchlist.textContent = String(m.watchlist_count);
    els.kpiEarly.textContent = String(m.early_radar_count);
    els.kpiBoard.textContent = String(m.board_count);

    els.methodFormula.textContent =
      `Implied Value = TVL × Peer Multiple × Growth (${mod.growth_factor_band[0].toFixed(2)}-${mod.growth_factor_band[1].toFixed(2)}×) × Age (${mod.age_factor_band[0].toFixed(2)}-${mod.age_factor_band[1].toFixed(2)}×) × Breadth (${mod.breadth_factor_band[0].toFixed(2)}-${mod.breadth_factor_band[1].toFixed(2)}×)`;

    els.methodNote.textContent =
      `Peer multiple = median(MCap/TVL) across ≥${mod.min_category_peers} token-bearing category peers (else global median ${mod.global_median_multiple.toFixed(3)}× across ${m.token_bearing_peers} peers), clipped [${mod.peer_multiple_clip[0].toFixed(2)}×, ${mod.peer_multiple_clip[1].toFixed(2)}×]. Already-trading protocols are excluded from the board, used only as peers.`;

    const topPeers = (radar.peer_benchmarks || [])
      .filter((b) => b.source === 'category')
      .sort((a, b) => b.peer_count - a.peer_count)
      .slice(0, 6);

    const pills = topPeers.map((b) => {
      const label = b.category.replace('Yield Aggregator', 'Yield Agg').replace('Basis Trading', 'Basis');
      return `<span class="peer-pill" title="${esc(b.category)} (${b.peer_count} peers)">${esc(label)} <strong>${b.applied_multiple.toFixed(2)}×</strong></span>`;
    });
    pills.push(`<span class="peer-pill peer-global" title="Global median (${m.token_bearing_peers} peers)">Global (${m.token_bearing_peers}) <strong>${mod.global_median_multiple.toFixed(2)}×</strong></span>`);
    els.peerRibbon.innerHTML = pills.join('');
  }

  function populateSelects() {
    const catCounts = Object.create(null);
    const chainCounts = Object.create(null);
    for (const r of radar.rows) {
      catCounts[r.category] = (catCounts[r.category] || 0) + 1;
      for (const ch of r.chains) chainCounts[ch] = (chainCounts[ch] || 0) + 1;
    }

    els.categorySelect.innerHTML =
      `<option value="all">All (${radar.meta.categories.length})</option>` +
      radar.meta.categories.map((c) => `<option value="${esc(c)}">${esc(c)} (${catCounts[c] || 0})</option>`).join('');

    const chains = Object.keys(chainCounts).sort((a, b) => chainCounts[b] - chainCounts[a] || (a < b ? -1 : 1));
    els.chainSelect.innerHTML =
      `<option value="all">All (${chains.length})</option>` +
      chains.map((ch) => `<option value="${esc(ch)}">${esc(ch)} (${chainCounts[ch]})</option>`).join('');
  }

  function hasActiveFilters() {
    return state.query.trim() !== '' || state.category !== 'all' || state.chain !== 'all' || state.tier !== 'all';
  }

  function getFilteredRows() {
    const q = state.query.trim().toLowerCase();
    const out = radar.rows.filter((r) => {
      if (state.tier !== 'all' && r.tier !== state.tier) return false;
      if (state.category !== 'all' && r.category !== state.category) return false;
      if (state.chain !== 'all' && !r.chains.includes(state.chain)) return false;
      if (q && !`${r.name} ${r.slug} ${r.category} ${r.chains.join(' ')}`.toLowerCase().includes(q)) return false;
      return true;
    });

    const key = state.sort;
    out.sort((a, b) => {
      if (key === 'change_7d') {
        const av = a.change_7d === null ? -1e9 : a.change_7d;
        const bv = b.change_7d === null ? -1e9 : b.change_7d;
        if (bv !== av) return bv - av;
      } else if (b[key] !== a[key]) {
        return b[key] - a[key];
      }
      return a.rank - b.rank;
    });
    return out;
  }

  function renderFilterSummary(rows) {
    const active = hasActiveFilters();
    els.resetBtn.hidden = !active && state.sort === 'implied_value_usd';
    els.resultCount.textContent = `Showing ${rows.length} / ${radar.rows.length}`;

    if (!active) {
      els.activeFilterBar.hidden = true;
      els.activeFilterBar.innerHTML = '';
      return;
    }

    const chips = [];
    if (state.tier !== 'all') chips.push(`<span class="filter-chip">Tier: ${esc(state.tier)}</span>`);
    if (state.category !== 'all') chips.push(`<span class="filter-chip">Category: ${esc(state.category)}</span>`);
    if (state.chain !== 'all') chips.push(`<span class="filter-chip">Chain: ${esc(state.chain)}</span>`);
    if (state.query.trim()) chips.push(`<span class="filter-chip">Query: ${esc(state.query.trim())}</span>`);

    const sumTvl = rows.reduce((s, r) => s + r.tvl_usd, 0);
    const sumImp = rows.reduce((s, r) => s + r.implied_value_usd, 0);
    els.activeFilterBar.hidden = false;
    els.activeFilterBar.innerHTML =
      `<div class="filter-pills">${chips.join('')}</div>` +
      `<div class="filter-summary">Matched ${rows.length} protocols · Combined TVL ${fmtUsd(sumTvl)} · Combined Implied ${fmtUsd(sumImp)}</div>`;
  }

  function renderPodium(rows) {
    const show = !hasActiveFilters() && state.sort === 'implied_value_usd' && !state.selectedSlug && rows.length >= 3;
    if (!show) {
      els.podiumGrid.innerHTML = '';
      return false;
    }

    els.podiumGrid.innerHTML = rows.slice(0, 3).map((r) => {
      const d = fmtDelta(r.change_7d);
      const tierCls = r.tier === 'Watchlist' ? 'tier-watchlist' : 'tier-early';
      const sigCls = r.signal_score >= 70 ? ' sig-hi' : '';
      return (
        `<button type="button" class="podium-card rank-${r.rank}" data-slug="${esc(r.slug)}">` +
          `<div class="podium-head">` +
            `<div class="podium-id">` +
              `<span class="podium-rank">#${r.rank}</span>` +
              `<div class="podium-title">` +
                `<div class="podium-name">${esc(r.name)}</div>` +
                `<div class="podium-sub">${esc(r.category)} · ${r.chains.length} ${r.chains.length === 1 ? 'chain' : 'chains'}</div>` +
              `</div>` +
            `</div>` +
            `<span class="tier-badge ${tierCls}">${esc(r.tier)}</span>` +
          `</div>` +
          `<div class="podium-metrics">` +
            `<div class="pm-cell"><span class="pm-lbl">Implied Value</span><span class="pm-val val-implied">${fmtUsd(r.implied_value_usd)}</span></div>` +
            `<div class="pm-cell"><span class="pm-lbl">TVL</span><span class="pm-val">${fmtUsd(r.tvl_usd)}</span></div>` +
            `<div class="pm-cell"><span class="pm-lbl">7d Change</span><span class="pm-val ${d.cls}">${d.text}</span></div>` +
          `</div>` +
          `<div class="podium-foot">` +
            `<span class="proto-chains">${esc(fmtChains(r.chains))}</span>` +
            `<div class="sig-wrap" style="width:94px"><div class="sig-bar"><div class="sig-fill${sigCls}" style="width:${r.signal_score}%"></div></div><span class="sig-num">${r.signal_score}</span></div>` +
          `</div>` +
        `</button>`
      );
    }).join('');
    return true;
  }

  function renderTable(rows, skipTop3) {
    if (rows.length === 0) {
      els.boardTbody.innerHTML = '';
      els.emptyState.hidden = false;
      return;
    }
    els.emptyState.hidden = true;

    const list = skipTop3 ? rows.slice(3) : rows;
    els.boardTbody.innerHTML = list.map((r) => {
      const d = fmtDelta(r.change_7d);
      const tierCls = r.tier === 'Watchlist' ? 'tier-watchlist' : 'tier-early';
      const sigCls = r.signal_score >= 70 ? ' sig-hi' : '';
      const cls = [r.rank <= 3 ? 'is-top3' : '', state.selectedSlug === r.slug ? 'is-selected' : ''].filter(Boolean).join(' ');
      const multTag = `${r.peer_multiple.toFixed(2)}× ${r.peer_multiple_source === 'category' ? 'cat' : 'glb'}`;
      return (
        `<tr class="${cls}" data-slug="${esc(r.slug)}">` +
          `<td class="col-rank"><span class="rank-num${r.rank <= 3 ? ' top-rank' : ''}">#${r.rank}</span></td>` +
          `<td class="col-proto"><div class="proto-cell">` +
            `<div class="proto-top"><span class="proto-name">${esc(r.name)}</span><span class="proto-cat">${esc(r.category)}</span></div>` +
            `<div class="proto-chains">${esc(fmtChains(r.chains))}</div>` +
          `</div></td>` +
          `<td class="col-tier"><span class="tier-badge ${tierCls}">${esc(r.tier)}</span></td>` +
          `<td class="col-num">${fmtUsd(r.tvl_usd)}</td>` +
          `<td class="col-num"><span class="${d.cls}">${d.text}</span></td>` +
          `<td class="col-num"><span class="implied-val">${fmtUsd(r.implied_value_usd)}</span><span class="mult-sub">${multTag}</span></td>` +
          `<td class="col-sig"><div class="sig-wrap"><div class="sig-bar"><div class="sig-fill${sigCls}" style="width:${r.signal_score}%"></div></div><span class="sig-num">${r.signal_score}</span></div></td>` +
        `</tr>`
      );
    }).join('');
  }

  function renderDetail() {
    const row = state.selectedSlug ? rowBySlug[state.selectedSlug] : null;
    if (!row) {
      document.body.classList.remove('drawer-open');
      els.detailDrawer.setAttribute('aria-hidden', 'true');
      return;
    }

    document.body.classList.add('drawer-open');
    els.detailDrawer.setAttribute('aria-hidden', 'false');

    const d = fmtDelta(row.change_7d);
    const tierCls = row.tier === 'Watchlist' ? 'tier-watchlist' : 'tier-early';
    const mod = radar.model;
    const [gLo, gHi] = mod.growth_factor_band;
    const [aLo, aHi] = mod.age_factor_band;
    const [bLo, bHi] = mod.breadth_factor_band;

    const peerDesc = row.peer_multiple_source === 'category'
      ? `${row.category} category median (${row.peer_sample_size} priced peers)`
      : `Global fallback median (${mod.global_median_multiple.toFixed(3)}×; ${row.peer_sample_size} ${row.category} peer${row.peer_sample_size === 1 ? '' : 's'} < ${mod.min_category_peers} min)`;

    const maxChains = 9;
    const chainPills = row.chains.slice(0, maxChains).map((c) => `<span class="chain-tag">${esc(c)}</span>`).join('') +
      (row.chains.length > maxChains ? `<span class="chain-tag">+${row.chains.length - maxChains} more</span>` : '');

    const checked = state.checkedSteps[row.slug] || Object.create(null);
    const stepsHtml = row.farm_steps.map((step, i) => (
      `<li class="farm-item${checked[i] ? ' is-checked' : ''}">` +
        `<input type="checkbox" data-step="${i}"${checked[i] ? ' checked' : ''}>` +
        `<span class="farm-step-idx">0${i + 1}</span><span>${esc(step)}</span>` +
      `</li>`
    )).join('');

    const ageTxt = row.age_days === null ? 'n/a listed' : `${row.age_days}d (${row.listed_at})`;
    const chgTxt = row.change_7d === null ? 'n/a 7d' : `${d.text} 7d`;
    const chnTxt = `${row.chains.length} ${row.chains.length === 1 ? 'chain' : 'chains'}`;
    const conf = row.confidence || 'Low';
    const confCls = 'conf-' + String(conf).toLowerCase();
    const bandTxt = `${fmtUsd(row.implied_low_usd)}–${fmtUsd(row.implied_high_usd)}`;

    els.drawerContent.innerHTML =
      `<div class="drawer-head"><div>` +
        `<div class="drawer-title-row">` +
          `<span class="rank-num${row.rank <= 3 ? ' top-rank' : ''}">#${row.rank}</span>` +
          `<h2 class="drawer-title">${esc(row.name)}</h2>` +
          `<span class="tier-badge ${tierCls}">${esc(row.tier)}</span>` +
        `</div>` +
        `<div class="drawer-meta"><span>${esc(row.category)}</span><span>·</span><span>${esc(row.slug)}</span><span>·</span><span>Records no token</span></div>` +
        `<div class="chain-tags">${chainPills}</div>` +
      `</div><button type="button" class="drawer-close" id="drawer-close-btn">CLOSE</button></div>` +

      `<div class="fact-grid">` +
        `<div class="fact-card"><div class="fact-top"><span class="fact-lbl">Implied Value</span><span class="conf-pill ${confCls}">${esc(conf)} conf</span></div><div class="fact-val accent-teal">${fmtUsd(row.implied_value_usd)}</div><div class="fact-sub">${esc(bandTxt)} (-30%/+40%)</div></div>` +
        `<div class="fact-card"><div class="fact-lbl">Snapshot TVL</div><div class="fact-val">${fmtUsd(row.tvl_usd)}</div></div>` +
        `<div class="fact-card"><div class="fact-lbl">7d Change</div><div class="fact-val ${d.cls}">${d.text}</div></div>` +
        `<div class="fact-card"><div class="fact-lbl">Signal Score</div><div class="fact-val accent-amber">${row.signal_score} / 100</div></div>` +
      `</div>` +

      `<div class="section-card">` +
        `<div class="section-title"><span>Implied Value Math Breakdown</span><span class="section-sub">Band: ${esc(bandTxt)} (-30%/+40% mult)</span></div>` +
        `<div class="math-grid">` +
          `<div class="math-box"><span class="math-k">TVL</span><span class="math-v">${fmtUsd(row.tvl_usd)}</span></div><span class="math-op">×</span>` +
          `<div class="math-box"><span class="math-k">Peer Mult</span><span class="math-v">${row.peer_multiple.toFixed(4)}×</span></div><span class="math-op">×</span>` +
          `<div class="math-box"><span class="math-k">Growth</span><span class="math-v">${row.growth_factor.toFixed(3)}×</span></div><span class="math-op">×</span>` +
          `<div class="math-box"><span class="math-k">Age</span><span class="math-v">${row.age_factor.toFixed(3)}×</span></div><span class="math-op">×</span>` +
          `<div class="math-box"><span class="math-k">Breadth</span><span class="math-v">${row.breadth_factor.toFixed(3)}×</span></div><span class="math-op">=</span>` +
          `<div class="math-box math-result"><span class="math-k">Implied</span><span class="math-v">${fmtExactUsd(row.implied_value_usd)}</span></div>` +
        `</div>` +
        `<div class="math-caption">Confidence: ${esc(conf)} · Peer basis: ${esc(peerDesc)}.</div>` +
      `</div>` +

      `<div class="section-card">` +
        `<div class="section-title"><span>Multiplier Gauges</span><span class="section-sub">Marker = 1.00× neutral</span></div>` +
        `<div class="gauges-grid">` +
          `<div class="gauge-card"><div class="gauge-head"><span class="gauge-name">Growth</span><span class="gauge-mult">${row.growth_factor.toFixed(3)}×</span></div>` +
            `<div class="gauge-track"><div class="gauge-fill" style="width:${gaugePct(row.growth_factor, gLo, gHi)}%"></div><div class="gauge-neutral" style="left:${gaugePct(1, gLo, gHi)}%"></div></div>` +
            `<div class="gauge-foot"><span>${esc(chgTxt)}</span><span>${gLo.toFixed(2)}-${gHi.toFixed(2)}</span></div></div>` +
          `<div class="gauge-card"><div class="gauge-head"><span class="gauge-name">Age</span><span class="gauge-mult">${row.age_factor.toFixed(3)}×</span></div>` +
            `<div class="gauge-track"><div class="gauge-fill gauge-amber" style="width:${gaugePct(row.age_factor, aLo, aHi)}%"></div><div class="gauge-neutral" style="left:${gaugePct(1, aLo, aHi)}%"></div></div>` +
            `<div class="gauge-foot"><span>${esc(ageTxt)}</span><span>${aLo.toFixed(2)}-${aHi.toFixed(2)}</span></div></div>` +
          `<div class="gauge-card"><div class="gauge-head"><span class="gauge-name">Breadth</span><span class="gauge-mult">${row.breadth_factor.toFixed(3)}×</span></div>` +
            `<div class="gauge-track"><div class="gauge-fill" style="width:${gaugePct(row.breadth_factor, bLo, bHi)}%"></div></div>` +
            `<div class="gauge-foot"><span>${esc(chnTxt)}</span><span>${bLo.toFixed(2)}-${bHi.toFixed(2)}</span></div></div>` +
        `</div>` +
      `</div>` +

      `<div class="section-card">` +
        `<div class="section-title"><span>Participation Plan Checklist</span><span class="section-sub">5 risk-capped steps</span></div>` +
        `<div class="farm-meta">` +
          `<span class="farm-pill">Fee Budget: <strong>${esc(row.farm_cost_band)}</strong></span>` +
          `<span class="farm-pill">Horizon: <strong>${esc(row.time_horizon)}</strong></span>` +
          `<span class="farm-pill">Max Exposure: <strong>${row.exposure_cap_pct.toFixed(1)}%</strong></span>` +
        `</div>` +
        `<ul class="farm-list">${stepsHtml}</ul>` +
      `</div>` +

      `<div class="risk-box"><strong>RISK CAP</strong>${esc(row.risk_note)}</div>`;

    const closeBtn = $('drawer-close-btn');
    if (closeBtn) closeBtn.addEventListener('click', () => { state.selectedSlug = null; renderAll(); });

    for (const cb of els.drawerContent.querySelectorAll('input[type="checkbox"][data-step]')) {
      cb.addEventListener('change', (ev) => {
        const idx = Number(ev.target.getAttribute('data-step'));
        if (!state.checkedSteps[row.slug]) state.checkedSteps[row.slug] = Object.create(null);
        state.checkedSteps[row.slug][idx] = Boolean(ev.target.checked);
        ev.target.parentNode.classList.toggle('is-checked', Boolean(ev.target.checked));
      });
    }
  }

  function syncControls() {
    els.searchInput.value = state.query;
    els.categorySelect.value = state.category;
    els.chainSelect.value = state.chain;
    els.sortSelect.value = state.sort;
    for (const btn of els.tierToggle.querySelectorAll('.tier-btn')) {
      btn.classList.toggle('is-active', btn.getAttribute('data-tier') === state.tier);
    }
  }

  function renderCategorySummary() {
    const list = radar.meta.category_summary || [];
    const show = hasActiveFilters() && !state.selectedSlug && list.length > 0;
    if (!show) {
      els.catSummaryPanel.hidden = true;
      els.catSummaryPanel.innerHTML = '';
      return;
    }

    const top = list.slice(0, 8);
    const maxImp = Math.max(1, top[0].combined_implied_usd);
    const tiles = top.map((c) => {
      const active = state.category === c.category ? ' is-active-cat' : '';
      const pct = clamp((c.combined_implied_usd / maxImp) * 100, 4, 100).toFixed(1);
      const multTxt = c.peer_source === 'category'
        ? `${c.median_peer_multiple.toFixed(2)}× med (${c.peer_count})`
        : `${c.applied_multiple.toFixed(2)}× glb` + (c.median_peer_multiple !== null ? ` · raw ${c.median_peer_multiple.toFixed(2)}×` : '');
      const wlTxt = c.watchlist_count > 0 ? `${c.watchlist_count} WL` : 'Early only';
      return (
        `<button type="button" class="cat-tile${active}" data-cat="${esc(c.category)}">` +
          `<div class="cat-tile-top"><span class="cat-tile-name">${esc(c.category)}</span><span class="cat-tile-cnt">${c.row_count} rows</span></div>` +
          `<div class="cat-tile-nums"><span class="cat-tile-imp">${fmtUsd(c.combined_implied_usd)}</span><span class="cat-tile-tvl">TVL ${fmtUsd(c.combined_tvl_usd)}</span></div>` +
          `<div class="cat-bar"><div class="cat-bar-fill" style="width:${pct}%"></div></div>` +
          `<div class="cat-tile-foot"><span>${esc(multTxt)}</span><span>${wlTxt}</span></div>` +
        `</button>`
      );
    }).join('');

    els.catSummaryPanel.hidden = false;
    els.catSummaryPanel.innerHTML =
      `<div class="cat-sum-head">` +
        `<span class="cat-sum-title">Board Category Landscape &middot; Top 8 by Combined Implied Value</span>` +
        `<span class="cat-sum-sub">${radar.meta.board_count} protocols across ${list.length} categories &middot; click tile to filter</span>` +
      `</div>` +
      `<div class="cat-sum-grid">${tiles}</div>`;
  }

  function renderAll() {
    syncControls();
    const rows = getFilteredRows();
    renderFilterSummary(rows);
    const skipTop3 = renderPodium(rows);
    renderTable(rows, skipTop3);
    renderCategorySummary();
    renderDetail();
  }

  function applyQueryParams() {
    const params = new URLSearchParams(window.location.search);
    const shot = params.get('shot');
    if (shot === 'board') {
      Object.assign(state, { query: '', category: 'all', chain: 'all', tier: 'all', sort: 'implied_value_usd', selectedSlug: null });
    } else if (shot === 'detail') {
      Object.assign(state, { query: '', category: 'all', chain: 'all', tier: 'all', sort: 'implied_value_usd', selectedSlug: radar.rows[0]?.slug || null });
    } else if (shot === 'filtered') {
      const cat = radar.meta.categories.includes('RWA') ? 'RWA' : (radar.meta.categories[0] || 'all');
      Object.assign(state, { query: '', category: cat, chain: 'all', tier: 'Watchlist', sort: 'implied_value_usd', selectedSlug: null });
    }
    if (params.has('q')) state.query = params.get('q') || '';
    if (params.has('tier')) state.tier = params.get('tier') || 'all';
    if (params.has('category')) state.category = params.get('category') || 'all';
    if (params.has('chain')) state.chain = params.get('chain') || 'all';
    if (params.has('sort')) state.sort = params.get('sort') || 'implied_value_usd';
    const slugParam = params.get('slug');
    if (slugParam && rowBySlug[slugParam]) state.selectedSlug = slugParam;
  }

  function bindEvents() {
    els.searchInput.addEventListener('input', () => { state.query = els.searchInput.value; renderAll(); });
    els.categorySelect.addEventListener('change', () => { state.category = els.categorySelect.value; renderAll(); });
    els.chainSelect.addEventListener('change', () => { state.chain = els.chainSelect.value; renderAll(); });
    els.sortSelect.addEventListener('change', () => { state.sort = els.sortSelect.value; renderAll(); });
    els.tierToggle.addEventListener('click', (ev) => {
      const btn = ev.target.closest('.tier-btn');
      if (!btn) return;
      state.tier = btn.getAttribute('data-tier') || 'all';
      renderAll();
    });
    els.resetBtn.addEventListener('click', () => {
      Object.assign(state, { query: '', category: 'all', chain: 'all', tier: 'all', sort: 'implied_value_usd' });
      renderAll();
    });
    const onPick = (ev) => {
      const hit = ev.target.closest('[data-slug]');
      if (!hit) return;
      const slug = hit.getAttribute('data-slug');
      if (!slug || !rowBySlug[slug]) return;
      state.selectedSlug = state.selectedSlug === slug ? null : slug;
      renderAll();
    };
    els.podiumGrid.addEventListener('click', onPick);
    els.boardTbody.addEventListener('click', onPick);
    els.catSummaryPanel.addEventListener('click', (ev) => {
      const tile = ev.target.closest('[data-cat]');
      if (!tile) return;
      const cat = tile.getAttribute('data-cat');
      if (!cat) return;
      state.category = state.category === cat ? 'all' : cat;
      renderAll();
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && state.selectedSlug) {
        state.selectedSlug = null;
        renderAll();
      }
    });
  }

  initHeaderAndMethod();
  populateSelects();
  applyQueryParams();
  bindEvents();
  renderAll();
})();
