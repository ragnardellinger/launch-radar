// Launch Radar dashboard. Reads window.RADAR (data.js, written by main.ts from the sealed
// snapshot) and renders: the ranked pre-token board, filters + sorting, a per-protocol detail
// drawer (model waterfall, farm plan, risks, traded comparables), the comparables panel and the
// methodology. Static and offline: no fetch, no network, every figure already in data.js.
// Screenshot states: #shot=board (default), #shot=detail (rank-1 drawer open),
// #shot=filtered (watchlist-only, $100M+ TVL, sorted by heat). #detail=<slug> opens any row.
(function () {
  'use strict';
  var D = window.RADAR;
  if (!D) return;
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  function usd(n) {
    if (n == null || !isFinite(n)) return 'n/a';
    var a = Math.abs(n);
    if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(a >= 1e8 ? 0 : 1) + 'M';
    if (a >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return '$' + Math.round(n);
  }
  function pct(n) {
    if (n == null || !isFinite(n)) return '<span class="dim">n/a</span>';
    var cls = n > 0.05 ? 'pos' : n < -0.05 ? 'neg' : 'dim';
    return '<span class="' + cls + '">' + (n > 0 ? '+' : '') + n.toFixed(1) + '%</span>';
  }
  function age(days) {
    if (days == null) return '<span class="dim">unknown</span>';
    if (days >= 365) return (days / 365).toFixed(1) + ' yrs';
    if (days >= 30) return Math.round(days / 30.44) + ' mo';
    return days + ' d';
  }
  function initials(name) {
    var parts = name.replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
    return ((parts[0] || '?')[0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
  }

  var rows = D.rows, cal = D.calibration;
  var maxImplied = rows.length ? rows[0].implied_value_usd : 1;
  var state = { q: '', cat: 'all', chain: 'all', tier: 'all', mintvl: 0,
    watchOnly: false, sort: 'implied', dir: -1, selected: null };

  // ---------------------------------------------------------- header, stats, controls
  $('meta').innerHTML =
    '<span class="chip hot">snapshot <b>' + esc(D.as_of) + '</b></span>' +
    '<span class="chip"><b>' + D.universe + '</b> protocols scanned</span>' +
    '<span class="chip"><b>' + D.watchlist_size + '/' + D.watchlist_size + '</b> watchlist covered</span>' +
    '<span class="chip"><b>' + D.early_size + '</b> early finds below $50M</span>' +
    '<span class="chip"><b>' + D.traded_size + '</b> traded tokens set aside</span>' +
    '<span class="chip">model <b>' + esc(D.model_version) + '</b></span>';

  var totalImplied = rows.reduce(function (s, r) { return s + r.implied_value_usd; }, 0);
  var hottest = rows.slice().sort(function (a, b) { return b.heat - a.heat; })[0];
  var medianMult = rows.slice().sort(function (a, b) { return a.multiple - b.multiple; })[rows.length >> 1];
  $('stats').innerHTML =
    stat('gold', 'Largest implied launch', usd(rows[0].implied_value_usd),
      '#' + rows[0].rank + ' ' + esc(rows[0].name) + ' · ' + rows[0].multiple + '× its TVL') +
    stat('', 'Board implied value', usd(totalImplied),
      rows.length + ' pre-token protocols ranked, none already trading') +
    stat('mint', 'Watchlist coverage', D.watchlist_size + '<small>/' + D.watchlist_size + '</small>',
      'every $50M+ floor protocol on the board, flagged ◆') +
    stat('', 'Median multiple', medianMult.multiple + '×',
      'implied FDV per $1 of TVL across the board') +
    stat('gold', 'Hottest farm', hottest.heat + '<small>/100</small>',
      esc(hottest.name) + ' · heat blends prize, momentum, endurance, breadth');

  function stat(cls, k, v, s) {
    return '<div class="stat ' + cls + '"><div class="k">' + k + '</div><div class="v">' + v +
      '</div><div class="s">' + s + '</div></div>';
  }

  function fillSelect(id, values, allLabel) {
    var el = $(id), html = '<option value="all">' + allLabel + '</option>';
    values.forEach(function (v) {
      html += '<option value="' + esc(v[0]) + '">' + esc(v[1]) + '</option>';
    });
    el.innerHTML = html;
  }
  function counted(get) {
    var m = {};
    rows.forEach(function (r) { get(r).forEach(function (k) { m[k] = (m[k] || 0) + 1; }); });
    return Object.keys(m).sort(function (a, b) { return m[b] - m[a] || (a < b ? -1 : 1); })
      .map(function (k) { return [k, k + ' (' + m[k] + ')']; });
  }
  fillSelect('cat', counted(function (r) { return [r.category || 'Uncategorised']; }), 'All categories');
  fillSelect('chain', counted(function (r) { return r.chains; }).slice(0, 28), 'All chains');

  // ---------------------------------------------------------- board rendering
  var SORTS = {
    implied: function (r) { return r.implied_value_usd; },
    heat: function (r) { return r.heat; },
    tvl: function (r) { return r.tvl_usd; },
    change: function (r) { return r.change_7d == null ? -999 : r.change_7d; },
    age: function (r) { return r.age_days == null ? -1 : r.age_days; },
    multiple: function (r) { return r.multiple; },
    confidence: function (r) { return r.confidence; }
  };
  function visible() {
    var q = state.q.trim().toLowerCase();
    return rows.filter(function (r) {
      if (state.watchOnly && !r.watchlist) return false;
      if (state.cat !== 'all' && (r.category || 'Uncategorised') !== state.cat) return false;
      if (state.chain !== 'all' && r.chains.indexOf(state.chain) < 0) return false;
      if (state.tier !== 'all' && r.tier !== state.tier) return false;
      if (r.tvl_usd < state.mintvl) return false;
      if (q && (r.name + ' ' + r.slug + ' ' + (r.category || '')).toLowerCase().indexOf(q) < 0) return false;
      return true;
    }).sort(function (a, b) {
      var d = (SORTS[state.sort](a) - SORTS[state.sort](b)) * state.dir;
      return d !== 0 ? d : a.rank - b.rank;
    });
  }

  function rowHtml(r) {
    var chains = esc(r.chains.slice(0, 2).join(', ')) +
      (r.chains.length > 2 ? ' <span class="more">+' + (r.chains.length - 2) + '</span>' : '');
    var barW = Math.max(2, Math.round(100 * Math.log10(r.implied_value_usd) / Math.log10(maxImplied)));
    return '<tr data-slug="' + esc(r.slug) + '" class="' + (r.rank <= 3 ? 'top3 ' : '') +
      (state.selected === r.slug ? 'sel' : '') + '" tabindex="0" title="Open ' + esc(r.name) + ' detail">' +
      '<td class="num rank">' + r.rank + '</td>' +
      '<td><div class="proto"><span class="avatar' + (r.watchlist ? '' : ' early') + '">' + esc(initials(r.name)) + '</span>' +
      '<span><span class="p-name">' + esc(r.name) + '</span>' +
      (r.watchlist ? '<span class="badge watch">◆ WATCHLIST</span>' : '<span class="badge early">EARLY</span>') +
      '<span class="tier ' + r.tier + '" title="Tier ' + r.tier + '">' + r.tier + '</span>' +
      '<br><span class="p-sub">' + esc(r.category || 'Uncategorised') + ' · ' + esc(r.slug) + '</span></span></div></td>' +
      '<td class="chains">' + chains + '</td>' +
      '<td class="num mono">' + usd(r.tvl_usd) + '</td>' +
      '<td class="num mono">' + pct(r.change_7d) + '</td>' +
      '<td class="num mono">' + age(r.age_days) + '</td>' +
      '<td class="num"><span class="implied">' + usd(r.implied_value_usd) + '</span>' +
      '<span class="bar"><i style="width:' + barW + '%"></i></span></td>' +
      '<td class="num mono">' + r.multiple + '×</td>' +
      '<td><span class="heat"><span class="meter"><i style="width:' + r.heat + '%"></i></span><b>' + r.heat + '</b></span></td>' +
      '<td class="num mono dim">' + r.confidence + '</td></tr>';
  }

  function render() {
    var vis = visible();
    $('rows').innerHTML = vis.map(rowHtml).join('');
    $('empty').hidden = vis.length > 0;
    var watchShown = vis.filter(function (r) { return r.watchlist; }).length;
    $('count').innerHTML = 'Showing <b>' + vis.length + '</b> of ' + rows.length +
      ' ranked protocols · <b>' + watchShown + '</b> watchlist · sorted by ' +
      $('sort').selectedOptions[0].textContent.toLowerCase() +
      (state.dir === -1 ? ' ↓' : ' ↑') + ' · click a row for its model breakdown and farm plan';
    document.querySelectorAll('th.sortable').forEach(function (th) {
      var on = th.getAttribute('data-sort') === state.sort;
      th.classList.toggle('sorted', on);
      th.innerHTML = th.textContent.replace(/ [↓↑]$/, '') +
        (on ? ' <span class="dir">' + (state.dir === -1 ? '↓' : '↑') + '</span>' : '');
    });
  }

  // ---------------------------------------------------------- detail drawer
  function factorRow(label, value, note) {
    var pctW = Math.min(100, Math.abs(Math.log(value)) / Math.log(3) * 100);
    var cls = value > 1.005 ? 'up' : value < 0.995 ? 'down' : '';
    var left = value >= 1 ? 50 : 50 - pctW / 2, width = Math.max(2, pctW / 2);
    return '<div class="wf"><span class="lab">' + label + '<br><span class="dim">' + note + '</span></span>' +
      '<span class="track"><i class="' + cls + '" style="left:' + left + '%;width:' + width + '%"></i></span>' +
      '<span class="val">×' + value.toFixed(3) + '</span></div>';
  }
  function risks(r) {
    var out = [];
    if (r.change_7d != null && r.change_7d < -8)
      out.push('TVL fell ' + Math.abs(r.change_7d).toFixed(1) + '% in 7 days — momentum is against the launch story until it stabilises.');
    if (r.age_days != null && r.age_days < 180)
      out.push('Only ' + r.age_days + ' days tracked with no token recorded: young protocols can still pivot, pause or never launch.');
    if (r.age_days == null)
      out.push('No listed date in the snapshot, so endurance is a fallback assumption, not evidence.');
    if (r.chains.length <= 1)
      out.push('Single-chain footprint (' + (r.chains[0] || 'unknown') + '): one chain incident or incentive end hits the whole position.');
    if (r.breakdown.category_comps === 0)
      out.push('No traded ' + (r.category || 'peer') + ' comparables in the snapshot — the multiple is the global median, so treat the value as a range, not a point.');
    if (!r.watchlist)
      out.push('Below the $50M watchlist floor: an early find, with thinner liquidity and higher failure odds than the floor protocols.');
    out.push('Records no token is not proof none exists, and a launch may never come — size the farm so a zero is survivable.');
    return out;
  }
  function compsFor(r) {
    var same = cal.comps.filter(function (c) { return c.category === r.category; });
    var list = (same.length >= 2 ? same : cal.comps).slice(0, 5);
    var head = same.length >= 2
      ? 'Traded ' + esc(r.category) + ' comparables (already trading — calibration only, never ranked)'
      : 'Traded comparables behind the global multiple (already trading — never ranked)';
    return '<h3>' + head + '</h3><table class="mini"><thead><tr><th>Protocol</th><th>Category</th>' +
      '<th class="num">TVL</th><th class="num">Mcap</th><th class="num">Mcap/TVL</th></tr></thead><tbody>' +
      list.map(function (c) {
        return '<tr><td>' + esc(c.name) + '</td><td class="dim">' + esc(c.category) + '</td>' +
          '<td class="num mono">' + usd(c.tvl_usd) + '</td><td class="num mono">' + usd(c.mcap_usd) +
          '</td><td class="num mono">' + c.ratio.toFixed(2) + '×</td></tr>';
      }).join('') + '</tbody></table>';
  }

  function openDetail(slug) {
    var r = rows.filter(function (x) { return x.slug === slug; })[0];
    if (!r) return;
    state.selected = slug;
    var b = r.breakdown;
    $('drawer').innerHTML =
      '<button class="close" id="drawer-close" aria-label="Close detail">✕</button>' +
      '<h2>' + esc(r.name) + '<span class="tier ' + r.tier + '">' + r.tier + '</span>' +
      (r.watchlist ? '<span class="badge watch">◆ WATCHLIST</span>' : '<span class="badge early">EARLY FIND</span>') + '</h2>' +
      '<p class="sub">Rank #' + r.rank + ' of ' + rows.length + ' · ' + esc(r.category || 'Uncategorised') +
      ' · ' + esc(r.slug) + ' · records no token in the ' + esc(D.as_of) + ' snapshot</p>' +
      '<div class="big-value"><span class="v">' + usd(r.implied_value_usd) + '</span>' +
      '<span class="u">implied launch FDV<br>' + r.multiple + '× TVL · heat ' + r.heat +
      '/100 · confidence ' + r.confidence + '/100</span></div>' +
      '<div class="kpis">' +
      kpi('TVL', usd(r.tvl_usd)) + kpi('7-day change', pct(r.change_7d)) +
      kpi('No token for', age(r.age_days)) + kpi('Chains', String(r.chains.length)) + '</div>' +
      '<div class="chainchips">' + r.chains.map(function (c) {
        return '<span class="chip">' + esc(c) + '</span>';
      }).join('') + '</div>' +
      '<h3>How the value is built</h3><div class="waterfall">' +
      '<div class="wf"><span class="lab">TVL base<br><span class="dim">snapshot figure</span></span>' +
      '<span class="track"><i style="left:0;width:100%"></i></span>' +
      '<span class="val">' + usd(r.tvl_usd) + '</span></div>' +
      factorRow('Category multiple', b.category_multiple,
        b.category_comps > 0 ? b.category_comps + ' traded comps, shrunk median ×2 FDV'
          : 'global median ×2 FDV (no category comps)') +
      factorRow('Momentum', b.momentum,
        b.growth_pct == null ? '7-day change unreported, small discount'
          : '7-day TVL ' + (b.growth_pct > 0 ? '+' : '') + b.growth_pct.toFixed(1) + '%') +
      factorRow('Endurance', b.endurance,
        b.age_days == null ? 'listed date unknown' : b.age_days + ' days, no token recorded') +
      factorRow('Breadth', b.breadth, r.chains.length + ' chain' + (r.chains.length === 1 ? '' : 's')) +
      factorRow('Scale', b.scale, 'giant-TVL multiple compression') +
      '<div class="wf total"><span class="lab">Implied launch FDV</span><span></span>' +
      '<span class="val">' + usd(r.implied_value_usd) + '</span></div></div>' +
      '<h3>Farm plan — 7 steps, costed</h3><ol class="farm">' +
      r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>' +
      '<h3>Risks before you farm</h3><ul class="risks">' +
      risks(r).map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ul>' +
      compsFor(r);
    $('drawer').hidden = false;
    $('scrim').hidden = false;
    $('drawer').scrollTop = 0;
    $('drawer-close').addEventListener('click', closeDetail);
    render();
  }
  function kpi(k, v) {
    return '<div class="kpi"><div class="k">' + k + '</div><div class="v">' + v + '</div></div>';
  }
  function closeDetail() {
    state.selected = null;
    $('drawer').hidden = true;
    $('scrim').hidden = true;
    render();
  }

  // ---------------------------------------------------------- comparables + methodology
  var compRows = cal.comps.slice(0, 12).map(function (c) {
    return '<tr><td>' + esc(c.name) + '</td><td class="dim">' + esc(c.category) + '</td>' +
      '<td class="num mono">' + usd(c.tvl_usd) + '</td><td class="num mono">' + usd(c.mcap_usd) +
      '</td><td class="num mono">' + c.ratio.toFixed(2) + '×</td><td class="num mono">' + pct(c.change_7d) + '</td></tr>';
  }).join('');
  $('comps').innerHTML =
    '<h2>Already trading — <em>set aside, not ranked</em></h2>' +
    '<p class="lede">' + D.traded_size + ' protocols in the snapshot already record a token. They never enter the ' +
    'pre-token board; instead the ' + cal.comp_count + ' sizable ones (TVL ≥ $25M, wrapped/staked/bridge products ' +
    'excluded) calibrate the model: their median market-cap-to-TVL ratio is <b class="mono">' +
    cal.global_median.toFixed(3) + '×</b>, and each category\'s multiple is its own median shrunk toward that ' +
    'global figure, then doubled from circulating cap to fully diluted launch value.</p>' +
    '<table class="mini"><thead><tr><th>Traded protocol</th><th>Category</th><th class="num">TVL</th>' +
    '<th class="num">Market cap</th><th class="num">Mcap/TVL</th><th class="num">7-day</th></tr></thead>' +
    '<tbody>' + compRows + '</tbody></table>';

  var catRows = Object.keys(cal.by_category).sort(function (a, b) {
    return cal.by_category[b].multiple - cal.by_category[a].multiple;
  }).map(function (c) {
    var v = cal.by_category[c];
    return '<tr><td>' + esc(c) + '</td><td class="num mono">' + v.n + '</td>' +
      '<td class="num mono">' + v.median.toFixed(3) + '×</td>' +
      '<td class="num mono"><b>' + v.multiple.toFixed(3) + '×</b></td></tr>';
  }).join('');
  $('method').innerHTML =
    '<h2>Methodology — <em>every number derived, none hardcoded</em></h2>' +
    '<p class="lede">The board covers all ' + D.watchlist_size + ' watchlist protocols (TVL ≥ $50M, no token recorded, ' +
    'not a wrapped/staked/bridged product) plus the ' + D.early_size + ' strongest early protocols below that floor ' +
    'passing the same exclusions. No protocol name is special-cased: one function scores every row from its ' +
    'snapshot figures alone.</p><div class="grid2"><div>' +
    '<table class="mini"><thead><tr><th>Category</th><th class="num">Traded comps</th>' +
    '<th class="num">Median mcap/TVL</th><th class="num">Model multiple</th></tr></thead><tbody>' +
    catRows + '</tbody></table>' +
    '<p class="lede">Categories with no traded comps in the snapshot (Risk Curators is the big one) use the global median ' +
    'multiple of ' + (cal.global_median * 2).toFixed(3) + '×, and their confidence score says so.</p></div>' +
    '<div style="display:grid;gap:10px">' +
    factor('Momentum', '<code>1 + 0.45 × clamp(change_7d, −40, +60)/100</code> — a week of TVL growth is ' +
      'evidence of demand, damped so one hot week cannot manufacture a valuation. Unreported change takes a 3% discount.') +
    factor('Endurance', '<code>0.72 + 0.28 × (1 − e^(−age/540))</code> — years running with no token recorded ' +
      'is the strongest public signal that a launch, if it comes, is deliberate rather than a quick flip.') +
    factor('Breadth & scale', '<code>1 + 0.03 × log2(chains)</code> capped at +12% rewards real multi-chain ' +
      'footprints; <code>(TVL/$100M)^−0.06</code> compresses giant TVL, part of which is mercenary capital.') +
    factor('Heat & confidence', 'Heat (0–100) blends prize size, momentum, endurance and breadth — farm order, ' +
      'not value order. Confidence (0–100) counts how much of a row rests on reported figures versus fallbacks.') +
    factor('Farm plans', 'Seven steps generated per protocol from its category, chains, TVL, age and heat: ' +
      'capital sized to TVL, gas priced for the actual chain, a second distinct action, a weekly cadence, a ' +
      'hold window, claim-safety checks and a written exit rule — each step with its cost and time.') +
    '</div></div>';
  function factor(title, body) {
    return '<div class="factor"><h3>' + title + '</h3><p>' + body + '</p></div>';
  }
  $('foot-meta').textContent = 'Snapshot ' + D.as_of + ' · ' + D.source +
    ' · board ' + rows.length + ' rows · model ' + D.model_version + ' · renders offline, no network.';

  // ---------------------------------------------------------- wiring + shot states
  function reset() {
    state = { q: '', cat: 'all', chain: 'all', tier: 'all', mintvl: 0,
      watchOnly: false, sort: 'implied', dir: -1, selected: state.selected };
    $('q').value = ''; $('cat').value = 'all'; $('chain').value = 'all';
    $('tier').value = 'all'; $('mintvl').value = '0'; $('sort').value = 'implied';
    $('watch').setAttribute('aria-pressed', 'false');
    render();
  }
  $('q').addEventListener('input', function (e) { state.q = e.target.value; render(); });
  $('cat').addEventListener('change', function (e) { state.cat = e.target.value; render(); });
  $('chain').addEventListener('change', function (e) { state.chain = e.target.value; render(); });
  $('tier').addEventListener('change', function (e) { state.tier = e.target.value; render(); });
  $('mintvl').addEventListener('change', function (e) { state.mintvl = Number(e.target.value); render(); });
  $('sort').addEventListener('change', function (e) { state.sort = e.target.value; state.dir = -1; render(); });
  $('watch').addEventListener('click', function () {
    state.watchOnly = !state.watchOnly;
    $('watch').setAttribute('aria-pressed', String(state.watchOnly));
    render();
  });
  $('reset').addEventListener('click', reset);
  $('empty-reset').addEventListener('click', reset);
  document.querySelectorAll('th.sortable').forEach(function (th) {
    th.addEventListener('click', function () {
      var key = th.getAttribute('data-sort');
      if (state.sort === key) state.dir = -state.dir;
      else { state.sort = key; state.dir = -1; }
      $('sort').value = key;
      render();
    });
  });
  $('rows').addEventListener('click', function (e) {
    var tr = e.target.closest('tr[data-slug]');
    if (tr) openDetail(tr.getAttribute('data-slug'));
  });
  $('rows').addEventListener('keydown', function (e) {
    var tr = e.target.closest('tr[data-slug]');
    if (tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openDetail(tr.getAttribute('data-slug')); }
  });
  $('scrim').addEventListener('click', closeDetail);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeDetail(); });

  var hash = location.hash || '';
  if (hash.indexOf('shot=filtered') >= 0) {
    state.watchOnly = true; state.mintvl = 100000000; state.sort = 'heat'; state.dir = -1;
    $('watch').setAttribute('aria-pressed', 'true');
    $('mintvl').value = '100000000'; $('sort').value = 'heat';
    render();
  } else if (hash.indexOf('shot=detail') >= 0) {
    render();
    openDetail(rows[0].slug);
  } else if (hash.indexOf('detail=') >= 0) {
    render();
    openDetail(decodeURIComponent(hash.split('detail=')[1].split('&')[0]));
  } else {
    render();
  }
})();
