import { pendingActions } from './pending.js';
// Repository-scoped Test Monitoring. All health classifications and estimates
// come from the backend; the browser does not infer results from missing data.
import { validRepo } from './core.mjs';
const svgNS = 'http://www.w3.org/2000/svg';
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const number = (x) =>
  finite(x) ? new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(x) : '—';
export const duration = (x) => {
  if (!finite(x) || x < 0) return '—';
  if (x < 1) return x === 0 ? '0s' : x.toFixed(1) + 's';
  const s = Math.round(x),
    h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60);
  return h ? h + 'h ' + m + 'm' : m ? m + 'm ' + (s % 60) + 's' : s + 's';
};
export const currency = (x) =>
  finite(x) && x >= 0
    ? x > 0 && x < 0.01
      ? '<$0.01'
      : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(x)
    : '—';
const percentage = (x) => (finite(x) ? number(x) + '%' : '—');
const signed = (x, suffix) =>
  finite(x) ? (x > 0 ? '+' : x < 0 ? '−' : '') + number(Math.abs(x)) + suffix : '—';
const date = (x) => {
  const d = new Date(x ?? NaN);
  return Number.isNaN(+d)
    ? '—'
    : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};
const day = (x) => {
  const d = new Date(x ?? NaN);
  return Number.isNaN(+d)
    ? '—'
    : d.toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' });
};
const text = (x, fallback = '—') => (typeof x === 'string' && x.length ? x : fallback);
const arr = (x) => (Array.isArray(x) ? x : []);
const labelCase = (x) =>
  text(x, 'Unknown')
    .replace(/[_-]/g, ' ')
    .replace(/^./, (s) => s.toUpperCase());
const node = (tag, cls, value) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (value !== undefined) n.textContent = value;
  return n;
};
const append = (parent, ...children) => {
  parent.append(...children);
  return parent;
};
const btn = (label, fn, cls = '', disabled = false, description) => {
  const n = node('button', cls, label);
  n.type = 'button';
  n.disabled = disabled;
  if (description) n.title = description;
  n.addEventListener('click', fn);
  return n;
};
const status = (cls, txt) => node('span', 'th-pill ' + cls, txt);
const metric = (label, value, help) => {
  const n = node('div', 'th-kv');
  n.append(node('span', 'th-muted', label), node('strong', '', value));
  if (help) n.append(node('small', 'th-muted', help));
  return n;
};
const table = (headers) => {
  const t = node('table', 'th-table'),
    head = node('thead'),
    tr = node('tr');
  for (const h of headers) {
    const n = node('th', '', h);
    n.scope = 'col';
    tr.append(n);
  }
  head.append(tr);
  const body = node('tbody');
  t.append(head, body);
  return { table: t, body };
};
const cell = (tr, ...children) => {
  const n = node('td');
  for (const c of children) if (c != null) n.append(typeof c === 'string' ? document.createTextNode(c) : c);
  tr.append(n);
  return n;
};
const empty = (title, detail) =>
  append(node('div', 'th-empty'), node('strong', '', title), node('p', 'th-muted', detail));
const section = (title, subtitle) => {
  const n = node('section', 'th-panel');
  n.append(
    append(
      node('div', 'th-panel-heading'),
      append(node('div'), node('h2', '', title), node('p', 'th-muted', subtitle)),
    ),
  );
  return n;
};
const keyRun = (r) => String(r?.runId) + ':' + String(r?.attempt ?? 1);
const active = (j) => ['running', 'queued', 'publishing', 'submitting', 'needs-review'].includes(j?.state);
export function runLane(r) {
  const scope = r?.branchScope;
  if (scope === 'queue' || r?.event === 'merge_group') return 'Merge queue';
  if (scope === 'main') return 'Default branch';
  if (scope === 'other') return 'Other branch';
  return 'Unclassified branch';
}
const workflowLane = (r) =>
  ({ suite: 'Test suite', checks: 'Fast checks', metadata: 'Metadata only' })[r?.lane] ||
  'Unknown workflow lane';
const runState = (r) =>
  r?.conclusion ||
  (r?.testResult === 'Passed' ? 'report passed' : r?.testResult === 'Failed' ? 'report failed' : r?.status) ||
  'unknown';
function runBadge(r) {
  const s = runState(r).toLowerCase();
  return status(
    ['success', 'report passed'].includes(s)
      ? 'good'
      : ['report failed', 'failure', 'timed_out', 'action_required'].includes(s)
        ? 'bad'
        : ['cancelled', 'canceled', 'skipped'].includes(s)
          ? 'neutral'
          : 'warn',
    labelCase(s),
  );
}
function githubRepoURL(repo) {
  const [owner, name] = repo.split('/');
  return 'https://github.com/' + encodeURIComponent(owner) + '/' + encodeURIComponent(name);
}
function repoURL(repo, run) {
  const id = String(run?.runId);
  return validRepo(repo) && /^\d+$/.test(id)
    ? githubRepoURL(repo) +
        '/actions/runs/' +
        id +
        (Number(run.attempt) > 1 ? '/attempts/' + Number(run.attempt) : '')
    : null;
}
function runLink(repo, r) {
  const url = repoURL(repo, r);
  if (!url) return node('span', 'th-muted', 'No GitHub run link');
  const a = node('a', 'th-run-link', 'Open in GitHub ↗');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}
const runTitle = (r) =>
  text(r?.workflow, 'Workflow') +
  ' #' +
  text(String(r?.runId ?? ''), 'unknown') +
  (Number(r?.attempt) > 1 ? ' · attempt ' + r.attempt : '');
const reportLabel = (r) =>
  r.reportStatus === 'available' || r.reportStatus === 'imported' || r.reportStatus === 'valid'
    ? 'Report available'
    : labelCase(r.reportStatus ?? 'not imported');
const costHelp = (r) =>
  finite(r.estimatedCostUsd)
    ? text(r.costBasis, 'Estimated runner cost; not an invoice')
    : 'No supported cost estimate';
const coverageHelp = (r) =>
  finite(r.coveragePct)
    ? [
        {
          'application-full-denominator': 'Full application denominator',
          'xccov-report': 'Xcode coverage report',
          'cobertura-line': 'Cobertura line coverage',
        }[r.coverageScope] ?? text(r.coverageScope, 'Reported coverage'),
        r.selectionScope === 'selected'
          ? 'Selected tests (not full-suite coverage)'
          : r.selectionScope === 'unknown'
            ? 'Test selection unknown'
            : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : 'No usable coverage report';
const runDurationHelp = (r) =>
  finite(r.durationSeconds) ? text(r.durationBasis, 'Workflow wall time') : 'No elapsed duration yet';
const periods = { day: 'day over day', week: 'week over week', month: 'month over month' };
const metrics = [
  {
    key: 'coveragePct',
    label: 'Code coverage',
    fmt: percentage,
    delta: (v, p) => signed(v - p, ' pp'),
    direction: 'up',
    note: 'Reported coverage only; missing reports are excluded.',
  },
  {
    key: 'averageEstimatedCostUsd',
    label: 'Average estimated runner cost per attempt',
    skipGaps: true,
    fmt: currency,
    delta: (v, p) => (p > 0 ? signed(((v - p) / p) * 100, '%') : v === p ? '0%' : 'No prior cost'),
    direction: 'down',
    note: 'Mean of known priced attempts, including failed or canceled attempts. Partial estimates include only priced runners; not billed totals.',
  },
  {
    key: 'durationSeconds',
    label: 'Wall duration',
    fmt: duration,
    delta: (v, p) => (p > 0 ? signed(((v - p) / p) * 100, '%') : v === p ? '0%' : 'No prior time'),
    direction: 'down',
    note: 'Average workflow wall time. Compare matching lanes and cohorts.',
  },
  {
    key: 'runnerMinutes',
    label: 'Runner occupancy',
    fmt: (x) => (finite(x) ? duration(x * 60) : '—'),
    delta: (v, p) => (p > 0 ? signed(((v - p) / p) * 100, '%') : v === p ? '0%' : 'No prior time'),
    direction: 'down',
    note: 'Average known summed runner time; historical log spans are proxies.',
  },
];
const ordered = (b) =>
  arr(b)
    .filter((x) => typeof x.date === 'string' && Number.isFinite(Date.parse(x.date)))
    .slice()
    .sort((a, c) => Date.parse(a.date) - Date.parse(c.date));
function adjacentDates(a, b, period) {
  const d = new Date(a),
    next = new Date(+d);
  if (period === 'month') next.setUTCMonth(next.getUTCMonth() + 1);
  else next.setUTCDate(next.getUTCDate() + (period === 'week' ? 7 : 1));
  return next.toISOString().slice(0, 10) === new Date(b).toISOString().slice(0, 10);
}
export function trendDelta(buckets, period, metric) {
  const sorted = ordered(buckets).filter((b) => !metric.skipGaps || finite(b[metric.key])),
    last = sorted.at(-1),
    prev = sorted.at(-2);
  if (
    !last ||
    !prev ||
    (!metric.skipGaps && !adjacentDates(prev.date, last.date, period)) ||
    !finite(last[metric.key]) ||
    !finite(prev[metric.key])
  )
    return null;
  const diff = last[metric.key] - prev[metric.key];
  return {
    label: metric.delta(last[metric.key], prev[metric.key]),
    tone: diff === 0 ? 'neutral' : (metric.direction === 'up' ? diff > 0 : diff < 0) ? 'good' : 'bad',
  };
}
function svg(tag, attributes = {}) {
  const n = document.createElementNS(svgNS, tag);
  for (const [k, v] of Object.entries(attributes)) n.setAttribute(k, String(v));
  return n;
}
function trendChart(buckets, metric, period) {
  const points = ordered(buckets).filter((b) => !metric.skipGaps || finite(b[metric.key])),
    valid = points.filter((b) => finite(b[metric.key]));
  if (!valid.length)
    return empty(
      'No reported data',
      'Sync a repository with compatible test artifacts to populate this trend.',
    );
  const chart = svg('svg', {
    viewBox: '0 0 340 116',
    role: 'img',
    'aria-label':
      metric.label +
      ' over time: ' +
      valid.map((b) => day(b.date) + ' ' + metric.fmt(b[metric.key])).join(', '),
    class: 'th-chart',
  });
  const w = 340,
    h = 116,
    left = 3,
    right = 5,
    top = 11,
    bottom = 26;
  const values = valid.map((b) => b[metric.key]),
    min = Math.min(...values),
    max = Math.max(...values);
  const lo = min === max ? Math.max(0, min - Math.max(1, Math.abs(min) * 0.04)) : min,
    hi = min === max ? max + Math.max(1, Math.abs(max) * 0.04) : max;
  const first = Date.parse(points[0].date),
    last = Date.parse(points.at(-1).date),
    x = (b) =>
      last === first ? w / 2 : left + ((Date.parse(b.date) - first) / (last - first)) * (w - left - right),
    y = (b) => top + ((hi - b[metric.key]) / (hi - lo)) * (h - top - bottom);
  for (const f of [0, 0.5, 1])
    chart.append(
      svg('line', {
        x1: left,
        y1: top + (h - top - bottom) * f,
        x2: w - right,
        y2: top + (h - top - bottom) * f,
        class: 'th-gridline',
      }),
    );
  let pen = '',
    prev = null;
  for (const b of points) {
    if (!finite(b[metric.key])) {
      prev = null;
      continue;
    }
    pen +=
      (prev && (metric.skipGaps || adjacentDates(prev.date, b.date, period)) ? ' L' : ' M') +
      x(b).toFixed(2) +
      ' ' +
      y(b).toFixed(2);
    prev = b;
  }
  chart.append(
    svg('path', {
      d: pen.trim(),
      class: 'th-line',
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
      fill: 'none',
    }),
  );
  for (const b of valid) {
    const p = svg('circle', { cx: x(b), cy: y(b), r: 2.7, class: 'th-point' });
    const hint = svg('title');
    hint.textContent =
      day(b.date) +
      ' · ' +
      metric.fmt(b[metric.key]) +
      (metric.skipGaps
        ? ' · ' +
          number(b.costKnownCount) +
          ' priced attempts · ' +
          number(b.costPartialCount) +
          ' partial estimates'
        : '');
    p.append(hint);
    chart.append(p);
  }
  const start = svg('text', { x: left, y: h - 4, class: 'th-axis' });
  start.textContent = day(points[0].date);
  chart.append(start);
  if (points.length > 1) {
    const end = svg('text', { x: w - right, y: h - 4, 'text-anchor': 'end', class: 'th-axis' });
    end.textContent = day(points.at(-1).date);
    chart.append(end);
  }
  return chart;
}
function trendCard(buckets, period, metric) {
  const n = node('article', 'th-trend'),
    last = ordered(buckets)
      .filter((b) => finite(b[metric.key]))
      .at(-1);
  n.append(
    node('span', 'th-trend-label', metric.label),
    node('strong', 'th-value', metric.fmt(last?.[metric.key])),
  );
  const change = trendDelta(buckets, period, metric);
  n.append(
    append(
      node('div', 'th-change'),
      status(change?.tone ?? 'neutral', change?.label ?? 'No comparable previous ' + period),
      node('span', 'th-muted', metric.skipGaps ? 'versus previous observed ' + period : periods[period]),
    ),
  );
  n.append(trendChart(buckets, metric, period));
  n.append(node('small', 'th-muted', (last ? 'Latest reported ' + day(last.date) + '. ' : '') + metric.note));
  if (metric.skipGaps && last)
    n.append(
      node(
        'small',
        'th-muted',
        number(last.costKnownCount) +
          ' of ' +
          number(last.workflowCount) +
          ' attempts priced · ' +
          number(last.costPartialCount) +
          ' partial estimates; periods without priced runs omitted.',
      ),
    );
  if (metric.key === 'durationSeconds' && last)
    n.append(
      node(
        'small',
        'th-muted',
        'Median ' + duration(last.p50DurationSeconds) + ' · p90 ' + duration(last.p90DurationSeconds),
      ),
    );
  return n;
}
// The chart is explicitly page-aligned: one bar for each listed attempt,
// oldest to newest, and never substitutes runner occupancy or a zero for unknown.
const runDate = (r) => r.startedAt ?? r.reportedAt ?? r.createdAt;
const hasDuration = (r) => finite(r.durationSeconds) && r.durationSeconds >= 0;
const durationBasisLabel = (r) =>
  r.durationBasis === 'job-window'
    ? 'Measured job window'
    : r.durationBasis === 'run-timestamps-approximate'
      ? 'Approximate run timestamps'
      : 'Unspecified timing basis';
function runDurationChart(items, page) {
  const figure = node('div', 'th-run-chart-figure');
  const sorted = arr(items)
    .map((r, index) => ({ r, index, date: Date.parse(runDate(r)) }))
    .sort(
      (a, b) =>
        (Number.isFinite(a.date) ? a.date : Infinity) - (Number.isFinite(b.date) ? b.date : Infinity) ||
        a.index - b.index,
    )
    .map((x) => x.r);
  const known = sorted.filter(hasDuration),
    missing = sorted.length - known.length;
  figure.append(
    append(
      node('div', 'th-run-chart-heading'),
      node('strong', '', 'Wall duration by run'),
      node(
        'small',
        'th-muted',
        'Page ' + page + ' · ' + number(sorted.length) + ' attempts · oldest to newest · seconds/minutes',
      ),
    ),
  );
  if (!known.length) {
    figure.append(
      empty(
        'No wall durations on this page',
        'Timing is unavailable for these ' +
          number(missing) +
          ' workflow attempts. Unknown durations are not zero.',
      ),
    );
    return figure;
  }
  const max = Math.max(...known.map((r) => r.durationSeconds), 1),
    steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 28800],
    step = steps.find((x) => x >= max / 4) ?? Math.ceil(max / 14400) * 3600;
  const upper = Math.ceil(max / step) * step,
    w = Math.max(480, 68 + sorted.length * 88),
    h = 255,
    left = 55,
    right = 12,
    top = 24,
    bottom = 57,
    plotH = h - top - bottom;
  const width = (w - left - right) / sorted.length,
    y = (v) => top + plotH * (1 - v / upper),
    displayDate = (r) => (runDate(r) ? date(runDate(r)) : 'Date unavailable');
  const describe = (r) =>
    runTitle(r) +
    ' · ' +
    displayDate(r) +
    ' · ' +
    labelCase(runState(r)) +
    ' · ' +
    (hasDuration(r)
      ? duration(r.durationSeconds) + ' (' + durationBasisLabel(r) + ')'
      : 'Wall duration unavailable');
  const chart = svg('svg', {
    viewBox: '0 0 ' + w + ' ' + h,
    role: 'img',
    'aria-label':
      'Wall duration by run, page ' + page + ', oldest to newest: ' + sorted.map(describe).join('; '),
    class: 'th-run-chart',
    style: 'min-width:' + w + 'px',
  });
  const tickLabel = (v) => (v >= 60 ? number(v / 60) + 'm' : v + 's');
  for (let tick = 0; tick <= upper; tick += step) {
    const pos = y(tick);
    chart.append(svg('line', { x1: left, y1: pos, x2: w - right, y2: pos, class: 'th-gridline' }));
    const l = svg('text', { x: left - 8, y: pos + 3, 'text-anchor': 'end', class: 'th-axis' });
    l.textContent = tickLabel(tick);
    chart.append(l);
  }
  sorted.forEach((r, i) => {
    const center = left + width * (i + 0.5),
      known = hasDuration(r),
      g = svg('g', {
        class: 'th-run-chart-attempt',
        'data-run-id': String(r.runId),
        'data-attempt': String(r.attempt ?? 1),
      }),
      title = svg('title');
    title.textContent = describe(r);
    g.append(title);
    if (known) {
      const position = y(r.durationSeconds),
        barWidth = Math.min(42, width * 0.58),
        cls = r.durationBasis === 'job-window' ? 'th-run-bar measured' : 'th-run-bar approximate';
      // A genuine reported zero is a baseline marker, not a missing value.
      if (r.durationSeconds === 0)
        g.append(
          svg('line', {
            x1: center - barWidth / 2,
            y1: position,
            x2: center + barWidth / 2,
            y2: position,
            class: cls + ' zero',
          }),
        );
      else
        g.append(
          svg('rect', {
            x: center - barWidth / 2,
            y: position,
            width: barWidth,
            height: y(0) - position,
            rx: 3,
            class: cls,
          }),
        );
      const value = svg('text', {
        x: center,
        y: position - 7,
        'text-anchor': 'middle',
        class: 'th-run-value',
      });
      value.textContent = duration(r.durationSeconds);
      g.append(value);
    } else {
      const unknown = svg('text', {
        x: center,
        y: top + plotH / 2,
        'text-anchor': 'middle',
        class: 'th-axis th-run-unknown',
      });
      unknown.textContent = 'N/A';
      g.append(unknown);
    }
    const label = svg('text', { x: center, y: h - 35, 'text-anchor': 'middle', class: 'th-axis' });
    label.textContent = '#' + String(r.runId);
    g.append(label);
    const stamp = svg('text', { x: center, y: h - 21, 'text-anchor': 'middle', class: 'th-axis' });
    stamp.textContent =
      (runDate(r) && Number.isFinite(Date.parse(runDate(r)))
        ? new Date(runDate(r)).toLocaleDateString([], { month: 'short', day: 'numeric' })
        : 'No date') +
      ' · a' +
      (r.attempt ?? 1);
    g.append(stamp);
    chart.append(g);
  });
  const scroll = append(node('div', 'th-run-chart-scroll'), chart);
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', 'Scrollable recent workflow duration chart');
  figure.append(scroll);
  const legend = node('div', 'th-run-chart-legend');
  for (const [cls, label] of [
    ['measured', 'Measured job window'],
    ['approximate', 'Approximate / unspecified timing'],
    ['unknown', 'Unavailable (N/A)'],
  ])
    legend.append(
      append(node('span', 'th-muted'), node('span', 'th-chart-key ' + cls), document.createTextNode(label)),
    );
  figure.append(
    legend,
    node(
      'p',
      'th-muted',
      number(known.length) +
        ' / ' +
        number(sorted.length) +
        ' attempts have wall duration. Same results as the table on this page; failed and canceled attempts included. Not billed compute time.',
    ),
  );
  return figure;
}
function environment(r) {
  const env = r?.environment;
  if (!env) return 'Execution environment not reported';
  if (typeof env === 'string') return env;
  const bits = Object.entries(env)
    .filter(([, v]) => typeof v === 'string' || finite(v))
    .map(([k, v]) => labelCase(k.replace(/([a-z])([A-Z])/g, '$1 $2')) + ': ' + v);
  return bits.join(' · ') || 'Execution environment not reported';
}
function phaseValues(r) {
  if (Array.isArray(r.phases)) return r.phases;
  if (r.phases && typeof r.phases === 'object')
    return Object.entries(r.phases).map(([name, v]) =>
      typeof v === 'object' && v ? { name, ...v } : { name, durationSeconds: v },
    );
  return [];
}
function timing(r) {
  const list = node('div', 'th-timing'),
    phases = phaseValues(r);
  const rows = phases.map((p) => ({
    name: text(p.name ?? p.phase ?? p.label, 'Phase'),
    seconds: p.durationSeconds ?? p.seconds ?? p.duration,
    status:
      p.status ??
      p.conclusion ??
      (finite(p.statusCode) ? (p.statusCode === 0 ? 'success' : 'exit ' + p.statusCode) : undefined),
  }));
  if (!rows.length)
    return empty(
      'No phase breakdown',
      'This report does not contain phase timings. Workflow wall time can still be available.',
    );
  const max = Math.max(0, ...rows.map((p) => (finite(p.seconds) ? p.seconds : 0)));
  for (const p of rows) {
    const row = node('div', 'th-time-row'),
      label = append(
        node('div', 'th-time-label'),
        node('strong', '', labelCase(p.name)),
        node('small', 'th-muted', p.status ? labelCase(p.status) : ''),
      );
    const bar = svg('svg', {
      viewBox: '0 0 180 7',
      preserveAspectRatio: 'none',
      'aria-hidden': 'true',
      class: 'th-timing-bar',
    });
    bar.append(svg('rect', { x: 0, y: 0, width: 180, height: 7, rx: 3.5, class: 'th-bar-track' }));
    if (max && finite(p.seconds) && p.seconds >= 0)
      bar.append(
        svg('rect', { x: 0, y: 0, width: (180 * p.seconds) / max, height: 7, rx: 3.5, class: 'th-bar-fill' }),
      );
    row.append(label, bar, node('strong', 'th-num', duration(p.seconds)));
    list.append(row);
  }
  return list;
}
function phaseSummary(r) {
  const p = phaseValues(r).filter((p) => finite(p.durationSeconds ?? p.seconds ?? p.duration));
  return (
    p
      .slice(0, 3)
      .map(
        (x) =>
          labelCase(text(x.name ?? x.phase ?? x.label, 'Phase')) +
          ' ' +
          duration(x.durationSeconds ?? x.seconds ?? x.duration),
      )
      .join(' · ') || 'No phase report'
  );
}
function savingsText(h) {
  if (finite(h.estimatedRecoverableSeconds))
    return (
      'Estimated savings: ' +
      duration(h.estimatedRecoverableSeconds) +
      ' less test work / execution (latest − median). Not billed savings.'
    );
  if (finite(h.hypotheticalSeconds))
    return (
      'Estimated savings (hypothetical) if ' +
      number(h.hypotheticalPercent ?? 10) +
      '% faster: ' +
      duration(h.hypotheticalSeconds) +
      ' less test work / execution. Not billed savings.'
    );
  return 'No measured savings estimate.';
}
function signalLabel(h) {
  return h.regression ? 'Regressed' : h.expensive ? 'Expensive' : labelCase(h.state || h.status);
}
function health(t) {
  const h = t?.health ?? {},
    state = ['healthy', 'unhealthy', 'unknown'].includes(h.status) ? h.status : 'unknown';
  return {
    ...h,
    state,
    tone: state === 'healthy' ? 'good' : state === 'unhealthy' ? 'warn' : 'neutral',
    reason: text(h.reason, state === 'unknown' ? 'No comparable baseline.' : 'No rationale reported.'),
  };
}
function jobLabel(j) {
  return j.kind === 'investigate-tests'
    ? 'Investigate test health'
    : j.kind === 'fix-test'
      ? 'Optimize slow test'
      : labelCase(j.kind);
}
function jobTarget(j) {
  return text(
    j.suiteId ?? j.health?.suiteId ?? j.testId ?? j.testHealth?.testId ?? j.target?.testId,
    'Repository test health',
  );
}

export function initTestHealth({
  request,
  showJob,
  defaultRepo,
  repoChoices = [],
  notify = () => {},
  limit = 40,
  onRoute = () => {},
  root = document.getElementById('test-monitoring'),
}) {
  let repo = validRepo(defaultRepo) ? defaultRepo.toLowerCase() : '',
    choices = [],
    scope = 'queue',
    branch = '',
    lane = 'suite',
    branchOptions = [],
    period = 'day',
    page = 1,
    testPage = 1,
    testFilter = 'all',
    summary = null,
    runs = null,
    jobs = [],
    detail = null,
    selected = null,
    visible = false,
    version = 0,
    jobVersion = 0,
    loading = false,
    detailLoading = false,
    syncing = false,
    loadError = '',
    detailError = '',
    jobError = '',
    syncMessage = '',
    syncTimer = null,
    autoSync = false,
    lastRefreshAt = 0;
  const routeState = () => ({
    tab: 'test-monitoring',
    repo,
    scope,
    lane,
    period,
    branch,
    page,
    ...(selected ?? {}),
  });
  const publishRoute = (options) => onRoute(routeState(), options);
  const heading = node('section', 'intro th-intro'),
    intro = append(
      node('div'),
      append(node('div', 'eyebrow'), node('span'), document.createTextNode(' WORKSPACE / TEST MONITORING')),
      append(node('h1', '', 'Test health'), node('span', '', '.')),
      node('p', '', 'Find costly tests, catch regressions, and improve your CI.'),
    );
  const picker = node('form', 'th-repo-form'),
    input = node('input'),
    datalist = node('datalist');
  input.type = 'search';
  input.id = 'th-repository';
  input.placeholder = 'Select owner/repository';
  input.setAttribute('list', 'th-repos');
  input.setAttribute('aria-label', 'Test monitoring repository');
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.required = true;
  input.value = repo;
  datalist.id = 'th-repos';
  const label = node('label', 'th-muted', 'Repository');
  label.htmlFor = input.id;
  const choose = node('button', 'th-secondary', 'Select');
  choose.type = 'submit';
  picker.append(label, append(node('div', 'th-repo-field'), input, choose), datalist);
  const sync = btn('Sync reports', () => void syncReports(), 'th-primary', !repo);
  const controls = append(node('div', 'th-controls'), picker, sync);
  heading.append(intro, controls);
  const nav = node('section', 'th-filters'),
    scopePicker = node('div', 'th-segment'),
    lanePicker = node('div', 'th-segment'),
    periodPicker = node('div', 'th-segment'),
    scopeBtns = {},
    laneBtns = {},
    periodBtns = {};
  const selectScope = (next) => {
    if (scope === next) return;
    scope = next;
    branch = '';
    page = 1;
    selected = null;
    detail = null;
    summary = null;
    runs = null;
    publishRoute();
    render();
    void refresh();
  };
  for (const [k, v] of [
    ['all', 'All runs'],
    ['main', 'Default branch'],
    ['queue', 'Merge queue'],
  ]) {
    const b = btn(v, () => selectScope(k));
    scopeBtns[k] = b;
    scopePicker.append(b);
  }
  const selectLane = (next) => {
    if (lane === next) return;
    lane = next;
    page = 1;
    selected = null;
    detail = null;
    summary = null;
    runs = null;
    publishRoute();
    render();
    void refresh();
  };
  for (const [k, v] of [
    ['suite', 'Test suites'],
    ['checks', 'Fast checks'],
    ['all', 'All workflows'],
  ]) {
    const b = btn(v, () => selectLane(k));
    laneBtns[k] = b;
    lanePicker.append(b);
  }
  const selectPeriod = (next) => {
    if (period === next) return;
    period = next;
    summary = null;
    publishRoute();
    render();
    void refresh();
  };
  for (const [k, v] of [
    ['day', 'Daily'],
    ['week', 'Weekly'],
    ['month', 'Monthly'],
  ]) {
    const b = btn(v, () => selectPeriod(k));
    periodBtns[k] = b;
    periodPicker.append(b);
  }
  scopePicker.setAttribute('aria-label', 'Run source');
  lanePicker.setAttribute('aria-label', 'Workflow lane');
  periodPicker.setAttribute('aria-label', 'Trend period');
  const branchPicker = node('select', 'th-branch-picker');
  branchPicker.setAttribute('aria-label', 'Filter by branch');
  branchPicker.addEventListener('change', () => {
    branch = branchPicker.value;
    page = 1;
    selected = null;
    detail = null;
    summary = null;
    runs = null;
    publishRoute();
    render();
    void refresh();
  });
  nav.append(
    append(node('div', 'th-filter-block'), node('span', 'th-muted', 'Workflow lane'), lanePicker),
    append(node('div', 'th-filter-block'), node('span', 'th-muted', 'Run source'), scopePicker),
    append(node('div', 'th-filter-block'), node('span', 'th-muted', 'Branch'), branchPicker),
    append(node('div', 'th-filter-block'), node('span', 'th-muted', 'Trend period'), periodPicker),
  );
  const message = node('div', 'th-live');
  message.setAttribute('role', 'status');
  message.setAttribute('aria-live', 'polite');
  const overview = node('div', 'th-overview'),
    detailPanel = node('div', 'th-detail'),
    jobPanel = node('div', 'th-jobs');
  root.replaceChildren(heading, nav, message, overview, detailPanel, jobPanel);
  function setRepositories(next) {
    choices = [
      ...new Set(
        arr(next)
          .filter(validRepo)
          .map((r) => r.toLowerCase())
          .concat(repo ? [repo] : []),
      ),
    ].sort();
    datalist.replaceChildren(
      ...choices.map((r) => {
        const n = node('option');
        n.value = r;
        return n;
      }),
    );
  }
  setRepositories(repoChoices);
  function chooseRepo(next) {
    next = String(next ?? '')
      .trim()
      .toLowerCase();
    if (!validRepo(next)) {
      notify('Enter owner/repository.', true);
      return;
    }
    input.value = next;
    if (repo === next) {
      autoSync = true;
      void refresh();
      return;
    }
    repo = next;
    scope = 'queue';
    branch = '';
    lane = 'suite';
    branchOptions = [];
    setRepositories(choices);
    summary = runs = detail = selected = null;
    jobs = [];
    page = 1;
    testPage = 1;
    loadError = detailError = jobError = '';
    watchingImport = syncing = false;
    syncMessage = '';
    autoSync = true;
    clearTimeout(syncTimer);
    publishRoute();
    render();
    void refresh();
  }
  picker.addEventListener('submit', (e) => {
    e.preventDefault();
    chooseRepo(input.value);
  });
  input.addEventListener('change', () => {
    if (choices.includes(input.value.toLowerCase()) && input.value.toLowerCase() !== repo)
      chooseRepo(input.value);
  });
  function url(path, params = {}) {
    const q = new URLSearchParams({ repo, lane, ...(branch ? { branch } : {}), ...params });
    return '/api/test-health/' + path + '?' + q;
  }
  function restoreRoute(route) {
    const nextRepo = validRepo(route.repo) ? route.repo.toLowerCase() : repo;
    const next = {
      tab: 'test-monitoring',
      repo: nextRepo,
      scope: route.scope,
      lane: route.lane,
      period: route.period,
      branch: route.branch,
      page: route.page,
      ...(route.runId ? { runId: route.runId, attempt: route.attempt } : {}),
    };
    if (JSON.stringify(next) === JSON.stringify(routeState())) return;
    const repoChanged = repo !== next.repo;
    version++;
    jobVersion++;
    repo = next.repo;
    input.value = repo;
    scope = next.scope;
    lane = next.lane;
    period = next.period;
    branch = next.branch;
    page = next.page;
    selected = next.runId ? { runId: next.runId, attempt: next.attempt } : null;
    summary = runs = detail = null;
    loading = detailLoading = false;
    testFilter = 'all';
    testPage = 1;
    loadError = detailError = jobError = '';
    if (repoChanged) {
      branchOptions = [];
      jobs = [];
      watchingImport = syncing = false;
      syncMessage = '';
      clearTimeout(syncTimer);
      setRepositories(choices);
    } else if (syncing) watchSync(repo);
    render();
    if (visible) {
      autoSync = true;
      void refresh();
    }
  }
  function refreshControls() {
    for (const [k, v] of Object.entries(laneBtns)) v.setAttribute('aria-pressed', String(lane === k));
    for (const [k, v] of Object.entries(scopeBtns)) v.setAttribute('aria-pressed', String(scope === k));
    for (const [k, v] of Object.entries(periodBtns)) v.setAttribute('aria-pressed', String(period === k));
    const opts = branchOptions.filter((b) => scope === 'all' || b.scope === scope);
    const option = (value, label) => {
      const o = node('option', '', label);
      o.value = value;
      return o;
    };
    branchPicker.replaceChildren(
      option('', 'All branches'),
      ...opts.map((b) => option(b.name, b.name + (b.count != null ? ' (' + b.count + ')' : ''))),
      ...(branch && !opts.some((b) => b.name === branch) ? [option(branch, branch)] : []),
    );
    branchPicker.value = branch;
    sync.disabled = syncing || !repo || repo === 'demo/spectral';
    sync.textContent = syncing && !imports.has(repo) ? 'Syncing reports…' : 'Sync reports';
    imports.bind(sync, repo);
  }
  function renderMessage() {
    message.replaceChildren();
    if (loadError)
      message.append(
        node('p', 'th-error', loadError),
        btn('Retry', () => void refresh(), 'th-secondary'),
      );
    else if (loading) message.append(node('span', 'th-muted', 'Loading test health…'));
    else if (!repo) message.append(node('span', 'th-muted', 'Select a repository to get started.'));
    else if (!summary && !selected)
      message.append(node('span', 'th-muted', 'No test health snapshot loaded.'));
    if (summary?.sync?.lastChecked && !syncing)
      message.append(
        node(
          'span',
          'th-muted',
          'Last checked ' +
            date(summary.sync.lastChecked) +
            (summary.sync.watched ? ' · polling enabled' : ''),
        ),
      );
    if (syncing || syncMessage)
      message.append(
        node(
          'span',
          'th-muted',
          syncMessage || 'Importing existing workflow reports. No CI run is being started.',
        ),
      );
  }
  function oneRun(r) {
    if (!r?.runId) return;
    loading = false;
    selected = { runId: r.runId, attempt: r.attempt ?? 1 };
    detail = null;
    testFilter = 'all';
    testPage = 1;
    detailError = '';
    publishRoute();
    render();
    void loadDetail();
  }
  function back() {
    version++;
    selected = null;
    detail = null;
    detailLoading = false;
    detailError = '';
    publishRoute({ back: true });
    render();
    if (!summary || !runs) void refresh();
  }
  function jobBlockReason(kind, r, testId, suiteId) {
    if (!r?.runId) return 'The exact workflow run is unavailable.';
    if ((detail?.canAct ?? summary?.canAct) === false)
      return 'Connect NoMac and write access to this repository to start a paid job.';
    if (jobs.some((j) => active(j))) return 'A test-health job is already running or awaiting review.';
    if (suiteId) {
      const suite = summary?.slowSuites?.find((s) => s.id === suiteId);
      if (suite?.actionable !== true)
        return text(suite?.actionReason, 'Not enough verified matching suite reports.');
    }
    if (testId) {
      const h = detail?.tests?.find((t) => t.id === testId)?.health;
      if (h?.actionable !== true)
        return text(h?.actionReason, 'Not enough verified comparable history for a paid test action.');
    }
    return null;
  }
  const launches = pendingActions('health', request, notify, () => launches.any(repo) && refreshJobs());
  let watchingImport = false;
  const imports = pendingActions('imports', request, notify, () => {
    if (imports.has(repo) && !syncing) {
      watchingImport = true;
      syncing = true;
      watchSync(repo);
    } else if (!imports.has(repo) && watchingImport) {
      resetImport();
    }
  });
  const launchKey = (kind, r, testId, warningId, suiteId) =>
    JSON.stringify([repo, kind, r.runId, r.attempt ?? 1, testId, warningId, suiteId]);
  function actionControl(label, kind, r, testId, warningId, primary = false, suiteId) {
    const reason = jobBlockReason(kind, r, testId, suiteId),
      box = node('div', 'th-action-control');
    box.append(
      launches.bind(
        btn(
          label,
          () => void startAction(kind, r, testId, warningId, suiteId),
          primary ? 'th-primary' : 'th-secondary',
          !!reason,
          reason || 'Start a paid agent job with the selected evidence.',
        ),
        launchKey(kind, r, testId, warningId, suiteId),
      ),
    );
    if (reason) box.append(node('small', 'th-muted th-block', reason));
    return box;
  }
  async function startAction(kind, r, testId, warningId, suiteId) {
    if (jobBlockReason(kind, r, testId, suiteId)) return;
    const key = launchKey(kind, r, testId, warningId, suiteId),
      chosenRepo = repo;
    const target = { repo, kind, runId: r.runId, attempt: r.attempt ?? 1 };
    const result = await launches.send(
      key,
      { ...target, previous: jobs.map((j) => j.id) },
      '/api/test-health/action',
      {
        ...target,
        scope,
        period,
        lane,
        ...(branch ? { branch } : {}),
        ...(testId ? { testId } : {}),
        ...(suiteId ? { suiteId } : {}),
        ...(warningId ? { warningId } : {}),
      },
    );
    if (!result || chosenRepo !== repo) return;
    notify(kind === 'fix-test' ? 'Optimization job started.' : 'Investigation started.');
    await refreshJobs();
  }
  const syncState = (x) => x?.sync?.state ?? x?.sync?.status ?? x?.state ?? x?.status;
  const syncPending = (x) =>
    ['queued', 'pending', 'running', 'syncing', 'in_progress'].includes(syncState(x));
  function resetImport() {
    clearTimeout(syncTimer);
    syncTimer = null;
    watchingImport = syncing = false;
    syncMessage = '';
    render();
  }
  function syncComplete(x) {
    if (syncPending(x)) return false;
    const terminal = ['complete', 'failed'].includes(syncState(x));
    const tracked = imports.has(repo);
    const confirmed = imports.reconcile(repo, (item) => terminal && item.previous !== JSON.stringify(x.sync));
    if (tracked && !confirmed && !imports.has(repo)) resetImport();
    return terminal && (!tracked || confirmed);
  }
  function finishSync(x) {
    watchingImport = false;
    imports.finish(repo);
    syncing = false;
    clearTimeout(syncTimer);
    syncTimer = null;
    if (['failed', 'error'].includes(syncState(x))) {
      syncMessage =
        'Report sync failed: ' +
        text(x?.sync?.error ?? x?.error, 'Import unavailable.') +
        ' Check the connection and try again.';
      notify(syncMessage, true);
    } else {
      syncMessage = 'Report sync complete.';
      notify(syncMessage);
    }
    render();
  }
  function watchSync(current) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      if (current !== repo || !syncing) return;
      try {
        const requestUrl = url('summary', { scope, period }),
          snapshot = await request(requestUrl);
        if (current !== repo || !syncing) return;
        if (requestUrl !== url('summary', { scope, period })) {
          watchSync(current);
          return;
        }
        summary = snapshot;
        if (Array.isArray(snapshot.branches)) branchOptions = snapshot.branches;
        render();
        if (syncComplete(snapshot)) {
          finishSync(snapshot);
          await refresh();
        } else if (syncing) watchSync(current);
      } catch {
        if (current === repo) {
          syncMessage = 'Sync requested; status temporarily unavailable. Retrying…';
          renderControlsAndMessage();
          watchSync(current);
        }
      }
    }, 4000);
  }
  async function syncReports(before) {
    if (syncing || !repo || imports.has(repo)) return;
    const current = repo;
    syncMessage = 'Importing existing workflow reports. No CI run is being started.';
    const submission = imports.send(
      repo,
      { repo, previous: JSON.stringify(summary?.sync) },
      '/api/test-health/sync',
      { repo, limit, ...(typeof before === 'string' ? { before } : {}) },
      'Syncing…',
    );
    watchingImport = syncing = true;
    renderControlsAndMessage();
    const result = await submission;
    if (current !== repo) return;
    if (!result && !imports.has(repo)) {
      resetImport();
      return;
    }
    if (!result || result.background === true || syncPending(result)) {
      syncMessage = result
        ? 'Report sync queued. Existing run reports will appear as they are imported.'
        : 'Checking report sync status…';
      renderControlsAndMessage();
      watchSync(current);
    } else {
      finishSync(result);
      await refresh();
    }
  }
  function renderControlsAndMessage() {
    refreshControls();
    renderMessage();
  }
  function renderSummary() {
    if (!summary) {
      if (!loading)
        overview.append(
          empty('No test reports yet', 'Sync this repository to import existing GitHub Actions results.'),
        );
      return;
    }
    const s = summary;
    const buckets = arr(s.buckets),
      counts = s.counts ?? {};
    const grid = node('div', 'th-trends' + (buckets.some((b) => finite(b.runnerMinutes)) ? ' th-four' : ''));
    for (const m of metrics.filter(
      (m) => m.key !== 'runnerMinutes' || buckets.some((b) => finite(b.runnerMinutes)),
    ))
      grid.append(trendCard(buckets, period, m));
    overview.append(grid);
    const details = append(
      node('div', 'th-scope-note'),
      node(
        'span',
        'th-muted',
        branch
          ? 'Branch: ' + branch
          : scope === 'main'
            ? 'Default-branch results only. Merge-queue tests are excluded.'
            : scope === 'queue'
              ? 'Merge-queue candidates only; not proof of a successful merge.'
              : 'All recorded sources, including merge queue. Per-test health compares matching execution cohorts.',
      ),
    );
    if (finite(counts.runs))
      details.append(
        node(
          'span',
          'th-muted',
          number(counts.reports ?? 0) + ' / ' + number(counts.runs) + ' reports imported',
        ),
      );
    if (s.laneCounts)
      details.append(
        node(
          'span',
          'th-muted',
          number(s.laneCounts.suite) +
            ' test suites · ' +
            number(s.laneCounts.checks) +
            ' fast checks · ' +
            number(s.laneCounts.metadata) +
            ' metadata only',
        ),
      );
    if (finite(counts.costKnown) && finite(counts.runs))
      details.append(
        node(
          'span',
          'th-muted',
          number(counts.costKnown) + ' / ' + number(counts.runs) + ' runs have cost estimates',
        ),
      );
    overview.append(details);
    if (s.webhook) {
      const relay = node(
        'p',
        'th-muted th-relay',
        s.webhook.configured
          ? 'Signed webhook receiver enabled; HTTPS relay required.'
          : 'Live webhook delivery requires a configured HTTPS relay. This local app polls watched repositories every few minutes.',
      );
      if (s.webhook.configured) {
        relay.append(
          document.createTextNode(
            ' ' +
              number(s.webhook.pending) +
              ' pending · ' +
              number(s.webhook.failed) +
              ' failed deliveries.',
          ),
        );
      }
      overview.append(relay);
    }
    if (scope === 'main' && !buckets.length) {
      overview.append(
        append(
          empty(
            'No default-branch test runs',
            'Merge-queue results may still provide your most useful timing history.',
          ),
          btn('Show all runs', () => selectScope('all'), 'th-secondary'),
        ),
      );
    }
    const warnings = arr(s.warnings),
      alerts = arr(s.alerts),
      slowSuites = arr(s.slowSuites),
      warnPanel = section(
        'Test suite health',
        'Largest suites by measured case work, not runner wall time or billing. Savings estimates use existing reports. No paid investigation is required.',
      );
    warnPanel.className += ' th-suite-panel';
    if (!alerts.length && slowSuites.length && !slowSuites.some((t) => t.regression))
      warnPanel.append(
        node(
          'p',
          'th-muted',
          'No actionable regression in this snapshot. Relatively expensive suites can still be optimization candidates.',
        ),
      );
    if (!alerts.length && !slowSuites.length)
      warnPanel.append(
        empty(
          'No flagged suites in this snapshot',
          s.latest
            ? 'Suite regressions require matching inventory, outcomes and execution environment.'
            : 'No comparable test data yet.',
        ),
      );
    for (const alert of alerts) {
      const row = append(
        node('div', 'th-warning'),
        status('warn', 'Unhealthy'),
        append(node('div'), node('strong', '', alert.message)),
      );
      row.append(actionControl('Investigate', 'investigate-tests', alert, null, alert.id));
      warnPanel.append(row);
    }
    for (const w of warnings)
      warnPanel.append(
        node('p', 'th-muted', typeof w === 'string' ? w : text(w.message ?? w.reason, 'Report warning')),
      );
    for (const t of slowSuites.slice(0, 10)) {
      const info = append(
        node('div', 'th-suite-info'),
        status('warn', t.changedInventory ? 'Inventory changed' : signalLabel(t)),
        node('strong', 'th-test-name', text(t.id, 'Unknown suite')),
        node('p', 'th-muted', text(t.reason)),
        node(
          'small',
          'th-muted',
          number(t.caseCount) +
            ' cases · ' +
            number(t.measuredCount) +
            ' measured · ' +
            duration(t.latestSeconds) +
            ' · ' +
            percentage(t.sharePct) +
            ' of measured test work',
        ),
        node(
          'small',
          'th-muted th-block',
          'Median ' +
            duration(t.baselineMedianSeconds) +
            ' · p95 ' +
            duration(t.baselineP95Seconds) +
            ' · ' +
            number(t.baselineSamples) +
            ' matching samples',
        ),
      );
      const row = append(
        node('div', 'th-warning th-suite-row'),
        info,
        append(
          node('div', 'th-regression'),
          node('strong', '', t.regression ? signed(t.deltaPct, '%') : percentage(t.sharePct)),
          node(
            'small',
            'th-muted',
            t.regression ? 'Timing change vs historical median' : 'Share of measured test work (not savings)',
          ),
          node('small', 'th-muted th-block', savingsText(t)),
        ),
      );
      const source = s.slowRun || s.latest;
      if (source) {
        row.append(
          append(
            node('div', 'th-suite-actions'),
            actionControl('Investigate', 'investigate-tests', source, null, null, false, t.id),
            btn('Suite details', () => oneRun(source), 'th-secondary'),
          ),
        );
      }
      warnPanel.append(row);
    }
    if (slowSuites.length > 10)
      warnPanel.append(
        node(
          'p',
          'th-muted',
          'Showing first 10 suites. Open the latest report to review all suites and individual tests.',
        ),
      );
    if (s.latest) warnPanel.append(btn('View latest run', () => oneRun(s.latest), 'th-secondary'));
    overview.append(warnPanel);
  }
  function renderRuns() {
    const panel = section(
      'Recent workflow runs',
      'Wall duration is not billed compute time. Failed and canceled attempts remain visible.',
    );
    if (!runs || !arr(runs.items).length) {
      if (!loading)
        panel.append(
          empty(
            'No runs in this view',
            'Choose another workflow lane, branch source or sync existing workflow runs.',
          ),
        );
      overview.append(panel);
      return;
    }
    panel.append(runDurationChart(runs.items, page));
    const { table: t, body: b } = table([
      'Workflow / run',
      'Source',
      'Status',
      'Estimated cost',
      'Coverage',
      'Wall duration',
      'Phase timing',
      '',
    ]);
    for (const r of runs.items) {
      const row = node('tr'),
        title = btn(runTitle(r), () => oneRun(r), 'th-link'),
        id = append(
          node('div', 'th-run-title'),
          title,
          node(
            'small',
            'th-muted',
            date(r.startedAt ?? r.reportedAt ?? r.createdAt) + (r.startedAt ? '' : ' · report time'),
          ),
        );
      cell(row, id);
      cell(
        row,
        append(
          node('div', 'th-source'),
          status(runLane(r) === 'Merge queue' ? 'queue' : 'neutral', runLane(r)),
          node('small', 'th-muted', workflowLane(r)),
          node('small', 'th-muted', text(r.event, 'Unknown event')),
          node('small', 'th-muted', text(r.branch)),
        ),
      );
      cell(row, runBadge(r), node('small', 'th-muted th-block', reportLabel(r)));
      cell(
        row,
        node('strong', 'th-num', currency(r.estimatedCostUsd)),
        node('small', 'th-muted th-block', costHelp(r)),
      );
      cell(
        row,
        node('strong', 'th-num', percentage(r.coveragePct)),
        node('small', 'th-muted th-block', coverageHelp(r)),
      );
      cell(
        row,
        node('strong', 'th-num', duration(r.durationSeconds)),
        node('small', 'th-muted th-block', runDurationHelp(r)),
        finite(r.runnerMinutes)
          ? node('small', 'th-muted th-block', duration(r.runnerMinutes * 60) + ' runner occupancy')
          : null,
      );
      cell(row, node('small', 'th-muted', phaseSummary(r)));
      cell(
        row,
        btn('Details →', () => oneRun(r), 'th-secondary'),
      );
      b.append(row);
    }
    panel.append(append(node('div', 'th-table-scroll'), t));
    const max =
      finite(runs.total) && finite(runs.pageSize) && runs.pageSize > 0
        ? Math.ceil(runs.total / runs.pageSize)
        : null;
    panel.append(
      append(
        node('div', 'th-pagination'),
        node(
          'span',
          'th-muted',
          'Page ' + page + (max ? ' of ' + max : '') + ' · ' + number(runs.total) + ' runs',
        ),
        append(
          node('div', 'th-pagination-buttons'),
          btn(
            'Previous',
            () => {
              if (page > 1) {
                page--;
                publishRoute();
                runs = null;
                void refresh();
              }
            },
            'th-secondary',
            page <= 1 || loading,
          ),
          btn(
            'Next',
            () => {
              if (runs.hasMore) {
                page++;
                publishRoute();
                runs = null;
                void refresh();
              }
            },
            'th-secondary',
            !runs.hasMore || loading,
          ),
        ),
      ),
    );
    if (!runs.hasMore) {
      const oldest = runs.items.at(-1),
        before = oldest?.createdAt || oldest?.startedAt || oldest?.reportedAt;
      if (before && Number.isFinite(Date.parse(before)))
        panel.append(
          imports.bind(
            btn(
              'Import older runs',
              () => void syncReports(before),
              'th-secondary',
              syncing,
              'Read earlier GitHub Actions reports; no CI job starts',
            ),
            repo,
          ),
        );
    }
    overview.append(panel);
  }
  function renderJobs() {
    jobPanel.replaceChildren();
    if (!repo) return;
    const panel = section(
      'Test agent activity',
      'Investigation and optimization jobs are tracked separately from CI.',
    );
    if (jobError) panel.append(node('p', 'th-muted', jobError));
    else if (!jobs.length)
      panel.append(node('p', 'th-muted', 'No test agent activity recorded for this repository.'));
    for (const j of jobs
      .slice()
      .reverse()
      .filter((job, index) => index < 10 || active(job))) {
      const row = append(
        node('div', 'th-job-row'),
        append(
          node('div'),
          node('strong', '', jobLabel(j)),
          node('small', 'th-muted', jobTarget(j)),
          node('p', 'th-muted', text(j.note, '')),
        ),
        status(
          active(j) ? 'warn' : j.state === 'failed' ? 'bad' : 'neutral',
          labelCase(j.phase === 'waiting-for-mac' ? 'Waiting for Mac' : j.state),
        ),
      );
      const output = j.openedIssue || j.openedPR;
      if (output && validRepo(repo) && Number.isSafeInteger(output.number)) {
        const a = node('a', 'th-run-link', j.openedIssue ? 'Open issue ↗' : 'Open PR ↗');
        a.href = githubRepoURL(repo) + '/' + (j.openedIssue ? 'issues/' : 'pull/') + output.number;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        row.append(a);
      }
      if (j.id && typeof showJob === 'function')
        row.append(
          btn(j.state === 'needs-review' ? 'Review changes' : 'View job', () => showJob(j), 'th-secondary'),
        );
      panel.append(row);
    }
    jobPanel.append(panel);
  }
  function renderDetail() {
    detailPanel.replaceChildren();
    const backButton = btn('← Back to test health', back, 'th-secondary');
    detailPanel.append(backButton);
    if (detailError) {
      detailPanel.append(
        node('p', 'th-error', detailError),
        btn('Retry', () => void loadDetail(), 'th-secondary'),
      );
      return;
    }
    if (detailLoading || !detail) {
      detailPanel.append(empty('Loading run report…', 'Fetching the selected attempt.'));
      return;
    }
    const r = detail;
    const runActions = append(node('div', 'th-detail-actions'), runBadge(r), runLink(repo, r));
    const trend = arr(summary?.alerts).find((a) => keyRun(a) === keyRun(r));
    if (trend || r.healthAction?.actionable === true)
      runActions.append(actionControl('Investigate', 'investigate-tests', r, null, trend?.id, true));
    const top = append(
      node('section', 'th-panel th-run-detail'),
      append(
        node('div', 'th-detail-title'),
        append(
          node('div'),
          node('p', 'eyebrow', 'WORKFLOW RUN / ATTEMPT ' + (r.attempt ?? 1)),
          node('h2', '', runTitle(r)),
          node('p', 'th-muted', environment(r)),
        ),
        runActions,
      ),
    );
    top.append(
      node(
        'p',
        'th-muted',
        workflowLane(r) + ' · ' + text(r.laneReason, 'Workflow lane evidence unavailable.'),
      ),
    );
    top.append(
      append(
        node('div', 'th-metadata'),
        status(runLane(r) === 'Merge queue' ? 'queue' : 'neutral', runLane(r)),
        node('span', 'th-muted', text(r.event, 'Unknown event')),
        node('span', 'th-muted', text(r.branch)),
        node('span', 'th-muted', r.sha ? 'Commit ' + r.sha.slice(0, 12) : 'Commit unavailable'),
        node(
          'span',
          'th-muted',
          date(r.startedAt ?? r.reportedAt ?? r.createdAt) + (r.startedAt ? '' : ' · report time'),
        ),
      ),
    );
    if (r.queueTarget) top.append(node('p', 'th-muted', 'Merge-queue target: ' + r.queueTarget));
    if (r.defaultBranchContains)
      top.append(node('p', 'th-muted', 'Default-branch ancestry: ' + labelCase(r.defaultBranchContains)));
    top.append(
      append(
        node('div', 'th-detail-metrics'),
        metric('Estimated runner cost', currency(r.estimatedCostUsd), costHelp(r)),
        metric('Coverage', percentage(r.coveragePct), coverageHelp(r)),
        metric('Wall duration', duration(r.durationSeconds), runDurationHelp(r)),
        metric(
          'Runner time',
          finite(r.runnerMinutes) ? duration(r.runnerMinutes * 60) : '—',
          'Sum of reported runner occupancy; may exceed wall duration',
        ),
      ),
    );
    detailPanel.append(top);
    const phases = section(
      'Timing breakdown',
      'Measured phases are not necessarily additive when work overlaps.',
    );
    phases.append(timing(r));
    detailPanel.append(phases);
    if (arr(r.jobs).length) {
      const p = section(
          'Workflow jobs',
          'Compute estimates are attributed to the runner job, not individual test wall time.',
        ),
        { table: t, body: b } = table(['Job', 'Result', 'Duration', 'Estimated cost']);
      for (const j of r.jobs) {
        const row = node('tr');
        cell(row, text(j.name, 'Job'));
        cell(row, labelCase(j.conclusion));
        cell(row, duration(j.durationSeconds));
        cell(row, currency(j.estimatedCostUsd));
        b.append(row);
      }
      p.append(append(node('div', 'th-table-scroll'), t));
      detailPanel.append(p);
    }
    const tests = arr(r.tests)
      .slice()
      .sort(
        (a, b) =>
          (finite(b.durationSeconds) ? b.durationSeconds : -1) -
          (finite(a.durationSeconds) ? a.durationSeconds : -1),
      );
    if (arr(r.suites).length) {
      const suitePanel = section(
          'Test suite breakdown',
          'Sum of measured test-case time; parallel workers may overlap. Not additional billed wall time.',
        ),
        { table: st, body: sb } = table(['Suite', 'Cases', 'Measured test work', 'Share', 'Health']);
      for (const suite of r.suites) {
        const row = node('tr');
        cell(row, suite.id);
        cell(row, String(suite.caseCount));
        cell(row, duration(suite.latestSeconds));
        cell(row, percentage(suite.sharePct));
        cell(row, signalLabel(suite), node('small', 'th-muted th-block', suite.reason));
        sb.append(row);
      }
      suitePanel.append(append(node('div', 'th-table-scroll'), st));
      detailPanel.append(suitePanel);
    }
    const testPanel = section(
      'Ranked individual tests',
      'Slowest recorded test first. Regressed tests exceeded past comparable timings. Expensive tests are slow relative to this run, not necessarily regressions. An unknown classification is not healthy.',
    );
    if (tests.length)
      testPanel.append(
        append(
          node('div', 'th-run-health'),
          status('good', number(tests.filter((t) => health(t).state === 'healthy').length) + ' healthy'),
          status('warn', number(tests.filter((t) => health(t).state === 'unhealthy').length) + ' unhealthy'),
          status('neutral', number(tests.filter((t) => health(t).state === 'unknown').length) + ' unknown'),
        ),
      );
    if (!tests.length) {
      testPanel.append(
        empty(
          'No individual test results',
          text(
            r.reportIssue,
            'Report status: ' + reportLabel(r) + '. Test results cannot be ranked without a usable report.',
          ),
        ),
      );
      detailPanel.append(testPanel);
      return;
    }
    const filters = node('div', 'th-segment');
    for (const [k, v] of [
      ['all', 'All tests'],
      ['unhealthy', 'Unhealthy'],
      ['healthy', 'Healthy'],
      ['unknown', 'Unknown'],
    ]) {
      const b = btn(v, () => {
        testFilter = k;
        testPage = 1;
        renderDetail();
      });
      b.setAttribute('aria-pressed', String(testFilter === k));
      filters.append(b);
    }
    testPanel.append(filters);
    const filtered = tests.filter((t) => testFilter === 'all' || health(t).state === testFilter),
      start = (testPage - 1) * 25;
    if (!filtered.length)
      testPanel.append(empty('No tests match this filter', 'Choose another health status.'));
    else {
      const { table: t, body: b } = table([
        'Test case',
        'Health / rationale',
        'Outcome',
        'Duration',
        'Median / p95',
        'Regression',
        '',
      ]);
      for (const tcase of filtered.slice(start, start + 25)) {
        const h = health(tcase),
          row = node('tr');
        cell(row, node('strong', 'th-test-name', text(tcase.id, 'Unknown test')));
        cell(row, status(h.tone, signalLabel(h)), node('small', 'th-block th-muted', h.reason));
        cell(row, labelCase(tcase.outcome));
        cell(row, node('strong', 'th-num', duration(tcase.durationSeconds)));
        cell(
          row,
          duration(h.baselineMedianSeconds) + ' / ' + duration(h.baselineP95Seconds),
          node(
            'small',
            'th-muted th-block',
            finite(h.baselineSamples) ? number(h.baselineSamples) + ' samples' : 'Baseline unavailable',
          ),
        );
        cell(
          row,
          signed(h.deltaPct, '%'),
          node('small', 'th-muted th-block', h.state === 'unhealthy' ? savingsText(h) : ''),
        );
        if (h.state === 'unhealthy' && tcase.id) cell(row, actionControl('Fix', 'fix-test', r, tcase.id));
        else cell(row, '—');
        b.append(row);
      }
      testPanel.append(append(node('div', 'th-table-scroll'), t));
      testPanel.append(
        append(
          node('div', 'th-pagination'),
          node(
            'span',
            'th-muted',
            start + 1 + '–' + Math.min(start + 25, filtered.length) + ' of ' + filtered.length + ' tests',
          ),
          append(
            node('div', 'th-pagination-buttons'),
            btn(
              'Previous',
              () => {
                testPage--;
                renderDetail();
              },
              'th-secondary',
              testPage === 1,
            ),
            btn(
              'Next',
              () => {
                testPage++;
                renderDetail();
              },
              'th-secondary',
              start + 25 >= filtered.length,
            ),
          ),
        ),
      );
    }
    detailPanel.append(testPanel);
  }
  function render() {
    renderControlsAndMessage();
    overview.hidden = !!selected;
    detailPanel.hidden = !selected;
    overview.replaceChildren();
    if (selected) renderDetail();
    else {
      renderSummary();
      renderRuns();
    }
    renderJobs();
  }
  async function loadDetail() {
    if (!repo || !selected) return;
    const ticket = ++version,
      choice = { ...selected };
    detailLoading = true;
    detailError = '';
    render();
    try {
      const response = await request(url('detail', choice));
      if (ticket !== version || !selected || keyRun(choice) !== keyRun(selected)) return;
      detail = response.run ?? response;
    } catch (e) {
      if (ticket === version) detailError = 'Could not load this run: ' + e.message;
    } finally {
      if (ticket === version) {
        detailLoading = false;
        render();
      }
    }
  }
  async function refreshJobs() {
    if (!repo) return;
    const ticket = ++jobVersion,
      current = repo,
      previous = JSON.stringify(jobs);
    try {
      const response = await request(url('jobs'));
      if (ticket !== jobVersion || repo !== current) return;
      jobs = arr(response.jobs);
      jobError = '';
      launches.reconcile(repo, (item) =>
        jobs.some((j) =>
          item.job
            ? j.id === item.job
            : !item.previous.includes(j.id) &&
              j.kind === item.kind &&
              j.runId === item.runId &&
              j.attempt === item.attempt,
        ),
      );
    } catch (e) {
      if (ticket === jobVersion && repo === current) jobError = 'Job state unavailable: ' + e.message;
    }
    if (ticket === jobVersion && repo === current) {
      renderJobs();
      if (previous !== JSON.stringify(jobs)) {
        if (selected) renderDetail();
        else {
          overview.replaceChildren();
          renderSummary();
          renderRuns();
        }
      }
    }
  }
  async function refresh() {
    if (!repo) {
      render();
      return;
    }
    if (selected) {
      await Promise.all([loadDetail(), refreshJobs()]);
      return;
    }
    const ticket = ++version;
    loading = true;
    loadError = '';
    render();
    try {
      const results = await Promise.allSettled([
        request(url('summary', { scope, period })),
        request(url('runs', { scope, page })),
      ]);
      if (ticket !== version) return;
      lastRefreshAt = Date.now();
      if (results[0].status === 'fulfilled') {
        summary = results[0].value;
        if (Array.isArray(summary.branches)) branchOptions = summary.branches;
        if (syncing && syncComplete(summary)) finishSync(summary);
        else if (!syncing && syncPending(summary)) {
          syncing = true;
          syncMessage = 'Importing existing workflow reports…';
          watchSync(repo);
        }
      } else loadError = 'Could not load trends: ' + results[0].reason.message;
      if (results[1].status === 'fulfilled') runs = results[1].value;
      else loadError += (loadError ? ' · ' : '') + 'Could not load runs: ' + results[1].reason.message;
    } finally {
      if (ticket === version) {
        loading = false;
        render();
      }
    }
    void refreshJobs();
    if (ticket === version && autoSync) {
      autoSync = false;
      if (repo !== 'demo/spectral' && summary?.sync?.state === 'idle' && !summary?.sync?.watched)
        void syncReports();
    }
  }
  let timer;
  const show = () => {
    if (visible) return;
    visible = true;
    autoSync = true;
    void refresh();
    if (!timer)
      timer = setInterval(() => {
        if (visible && !document.hidden) {
          void refreshJobs();
          if (!syncing && !selected && Date.now() - lastRefreshAt > 60000) void refresh();
        }
      }, 12000);
  };
  const hide = () => {
    if (!visible) return;
    visible = false;
    version++;
    jobVersion++;
    loading = detailLoading = false;
    clearInterval(timer);
    timer = null;
  };
  render();
  return { show, hide, refresh, setRepositories, chooseRepo, routeState, restoreRoute };
}
