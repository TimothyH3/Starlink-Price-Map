const VALID_SITES = new Set(['portfolio', 'starlink-map']);
const VALID_EVENTS = new Set([
  'page_view',
  'cell_inspect',
  'address_search',
  'region_jump',
  'mobile_details_expand',
  'theme_toggle',
  'demo_open',
  'project_inspect',
  'starlink_map_click',
  'resume_click',
  'outbound_click',
  'contact_copy'
]);

const BOT_UA_RE = /(bot|crawler|spider|headless|slurp|curl|wget|python-requests|httpclient|ahrefs|semrush|bingpreview|uptime|pingdom)/i;
const UTF8_ENCODER = new TextEncoder();

function sanitizeToken(raw: unknown, fallback: string, maxLen: number = 48): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9 ._:/-]/g, '').slice(0, maxLen);
  return cleaned || fallback;
}

function sanitizeReferrerHost(rawRef: unknown): string {
  if (typeof rawRef !== 'string' || !rawRef.trim()) return 'direct';
  try {
    const parsed = new URL(rawRef.trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!host || host === 'tjhansen.net' || host === 'timothyh3.github.io') return 'internal';
    return sanitizeToken(host, 'direct', 64);
  } catch {
    return 'direct';
  }
}

function utcDayString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

async function computeDailyVisitorHash(
  day: string,
  site: string,
  request: Request,
  salt: string
): Promise<string> {
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || '0.0.0.0';
  const ua = (request.headers.get('User-Agent') || '').slice(0, 80);
  const material = `${day}|${site}|${ip}|${ua}|${salt}`;
  const digest = await crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(material));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 8; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function handleTrackAnalytics(
  request: Request,
  db: D1Database | undefined,
  corsHeaders: Record<string, string>,
  salt: string
): Promise<Response> {
  if (!corsHeaders['Access-Control-Allow-Origin']) {
    return new Response(null, { status: 403, headers: corsHeaders });
  }

  const ua = request.headers.get('User-Agent') || '';
  if (BOT_UA_RE.test(ua)) {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (!db) {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid analytics payload' }), {
      status: 400,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  const defaultSite = typeof body?.site === 'string' && VALID_SITES.has(body.site) ? body.site : '';
  const rawList: any[] = Array.isArray(body?.events)
    ? body.events.slice(0, 10)
    : (body && typeof body === 'object' ? [body] : []);

  const now = new Date();
  const day = utcDayString(now);
  const stmts: D1PreparedStatement[] = [];
  let pageViewContext: { site: string; device: string; refHost: string; country: string } | null = null;

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const site = typeof item.site === 'string' && VALID_SITES.has(item.site) ? item.site : defaultSite;
    const event = typeof item.event === 'string' && VALID_EVENTS.has(item.event) ? item.event : '';
    if (!site || !event) continue;

    const metric = sanitizeToken(item.metric, 'default', 48);
    stmts.push(
      db
        .prepare(
          `INSERT INTO analytics_daily_counts (day, site, event, metric, count) VALUES (?, ?, ?, ?, 1) ` +
          `ON CONFLICT(day, site, event, metric) DO UPDATE SET count = count + 1`
        )
        .bind(day, site, event, metric)
    );

    if (event === 'page_view' && !pageViewContext) {
      const cfCountry = (request as any).cf?.country;
      pageViewContext = {
        site,
        device: metric === 'mobile' || metric === 'tablet' ? metric : 'desktop',
        refHost: sanitizeReferrerHost(item.ref),
        country: sanitizeToken(typeof cfCountry === 'string' ? cfCountry : 'XX', 'XX', 8)
      };
    }
  }

  if (stmts.length === 0) {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  try {
    if (pageViewContext) {
      const visitorHash = await computeDailyVisitorHash(day, pageViewContext.site, request, salt);
      const visitorInsert = await db
        .prepare(`INSERT OR IGNORE INTO analytics_daily_visitors (day, site, visitor_hash) VALUES (?, ?, ?)`)
        .bind(day, pageViewContext.site, visitorHash)
        .run();

      if (Number(visitorInsert.meta?.changes || 0) > 0) {
        const bump = (ev: string, m: string) =>
          db
            .prepare(
              `INSERT INTO analytics_daily_counts (day, site, event, metric, count) VALUES (?, ?, ?, ?, 1) ` +
              `ON CONFLICT(day, site, event, metric) DO UPDATE SET count = count + 1`
            )
            .bind(day, pageViewContext!.site, ev, m);

        stmts.push(bump('unique_visitor', pageViewContext.device));
        stmts.push(bump('country', pageViewContext.country));
        if (pageViewContext.refHost !== 'internal') {
          stmts.push(bump('referrer', pageViewContext.refHost));
        }

        if (visitorHash.startsWith('0')) {
          const pruneDate = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
          stmts.push(
            db.prepare(`DELETE FROM analytics_daily_visitors WHERE day < ?`).bind(utcDayString(pruneDate))
          );
        }
      }
    }

    await db.batch(stmts);
  } catch (err) {
    console.warn('Analytics D1 write skipped:', err);
  }
  return new Response(null, { status: 204, headers: corsHeaders });
}

export async function handleGetAnalyticsSummary(
  db: D1Database,
  daysParam: number,
  corsHeaders: Record<string, string>
): Promise<Response> {
  const days = Math.min(90, Math.max(1, Math.round(daysParam || 30)));
  const now = new Date();
  const todayStr = utcDayString(now);
  const startDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)));
  const startStr = utcDayString(startDate);

  const res = await db
    .prepare(
      `SELECT day, site, event, metric, count FROM analytics_daily_counts ` +
      `WHERE day >= ? ORDER BY day ASC`
    )
    .bind(startStr)
    .all<{ day: string; site: string; event: string; metric: string; count: number }>();

  const dailyMap = new Map<
    string,
    {
      day: string;
      portfolioViews: number;
      portfolioUnique: number;
      portfolioActions: number;
      mapViews: number;
      mapUnique: number;
      mapActions: number;
    }
  >();

  for (let i = 0; i < days; i++) {
    const d = new Date(startDate.getTime() + i * 24 * 60 * 60 * 1000);
    const key = utcDayString(d);
    dailyMap.set(key, {
      day: key,
      portfolioViews: 0,
      portfolioUnique: 0,
      portfolioActions: 0,
      mapViews: 0,
      mapUnique: 0,
      mapActions: 0
    });
  }

  const devicesMap = new Map<string, number>();
  const countriesMap = new Map<string, number>();
  const referrersMap = new Map<string, number>();
  const mapRegionsMap = new Map<string, number>();
  const mapTiersMap = new Map<string, number>();
  const portfolioProjectsMap = new Map<string, number>();
  const outboundMap = new Map<string, number>();

  let mapSearches = 0;
  let mapCellInspects = 0;
  let mapDetailsExpands = 0;
  let mapThemeToggles = 0;
  let portfolioDemoOpens = 0;
  let portfolioStarlinkClicks = 0;
  let portfolioResumeClicks = 0;
  let portfolioContactCopies = 0;

  const inc = (m: Map<string, number>, k: string, amt: number) => {
    m.set(k, (m.get(k) || 0) + amt);
  };

  for (const row of res.results || []) {
    const cnt = Number(row.count) || 0;
    const dayBucket = dailyMap.get(row.day);

    if (row.event === 'page_view') {
      if (dayBucket) {
        if (row.site === 'portfolio') dayBucket.portfolioViews += cnt;
        else if (row.site === 'starlink-map') dayBucket.mapViews += cnt;
      }
      continue;
    }

    if (row.event === 'unique_visitor') {
      if (dayBucket) {
        if (row.site === 'portfolio') dayBucket.portfolioUnique += cnt;
        else if (row.site === 'starlink-map') dayBucket.mapUnique += cnt;
      }
      inc(devicesMap, row.metric || 'desktop', cnt);
      continue;
    }

    if (row.event === 'country') {
      inc(countriesMap, row.metric || 'XX', cnt);
      continue;
    }

    if (row.event === 'referrer') {
      inc(referrersMap, row.metric || 'direct', cnt);
      continue;
    }

    if (row.site === 'starlink-map') {
      if (dayBucket) dayBucket.mapActions += cnt;
      if (row.event === 'cell_inspect') {
        mapCellInspects += cnt;
        inc(mapTiersMap, row.metric || 'standard', cnt);
      } else if (row.event === 'region_jump') {
        inc(mapRegionsMap, row.metric || 'Reset US', cnt);
      } else if (row.event === 'address_search') {
        mapSearches += cnt;
      } else if (row.event === 'mobile_details_expand') {
        mapDetailsExpands += cnt;
      } else if (row.event === 'theme_toggle') {
        mapThemeToggles += cnt;
      }
    } else if (row.site === 'portfolio') {
      if (dayBucket) dayBucket.portfolioActions += cnt;
      if (row.event === 'demo_open') {
        portfolioDemoOpens += cnt;
      } else if (row.event === 'starlink_map_click') {
        portfolioStarlinkClicks += cnt;
      } else if (row.event === 'project_inspect') {
        inc(portfolioProjectsMap, row.metric || 'unknown', cnt);
      } else if (row.event === 'resume_click') {
        portfolioResumeClicks += cnt;
      } else if (row.event === 'outbound_click') {
        inc(outboundMap, row.metric || 'external', cnt);
      } else if (row.event === 'contact_copy') {
        portfolioContactCopies += cnt;
      }
    }
  }

  const daily = Array.from(dailyMap.values());
  const totals = daily.reduce(
    (acc, d) => {
      acc.portfolioViews += d.portfolioViews;
      acc.portfolioUnique += d.portfolioUnique;
      acc.portfolioActions += d.portfolioActions;
      acc.mapViews += d.mapViews;
      acc.mapUnique += d.mapUnique;
      acc.mapActions += d.mapActions;
      return acc;
    },
    {
      portfolioViews: 0,
      portfolioUnique: 0,
      portfolioActions: 0,
      mapViews: 0,
      mapUnique: 0,
      mapActions: 0
    }
  );

  const today = dailyMap.get(todayStr) || {
    day: todayStr,
    portfolioViews: 0,
    portfolioUnique: 0,
    portfolioActions: 0,
    mapViews: 0,
    mapUnique: 0,
    mapActions: 0
  };

  const toSorted = (m: Map<string, number>, limit: number = 15) =>
    Array.from(m.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, limit);

  return new Response(
    JSON.stringify({
      ok: true,
      windowDays: days,
      todayUtc: todayStr,
      generatedAt: now.toISOString(),
      totals: {
        ...totals,
        totalViews: totals.portfolioViews + totals.mapViews,
        totalUnique: totals.portfolioUnique + totals.mapUnique,
        totalActions: totals.portfolioActions + totals.mapActions
      },
      today: {
        ...today,
        totalViews: today.portfolioViews + today.mapViews,
        totalUnique: today.portfolioUnique + today.mapUnique,
        totalActions: today.portfolioActions + today.mapActions
      },
      daily,
      mapUsage: {
        cellInspects: mapCellInspects,
        addressSearches: mapSearches,
        mobileDetailsExpands: mapDetailsExpands,
        themeToggles: mapThemeToggles,
        cellTiers: toSorted(mapTiersMap, 10),
        regionJumps: toSorted(mapRegionsMap, 10)
      },
      portfolioUsage: {
        demoOpens: portfolioDemoOpens,
        starlinkMapClicks: portfolioStarlinkClicks,
        resumeClicks: portfolioResumeClicks,
        contactCopies: portfolioContactCopies,
        projectInspects: toSorted(portfolioProjectsMap, 10),
        outboundClicks: toSorted(outboundMap, 10)
      },
      devices: toSorted(devicesMap, 5),
      countries: toSorted(countriesMap, 15),
      referrers: toSorted(referrersMap, 15)
    }),
    {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store'
      }
    }
  );
}

export function renderAnalyticsDashboardHtml(): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Site Analytics — tjhansen.net</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #050505;
      --card: #0c0c0c;
      --border: rgba(255,255,255,0.12);
      --text: #f5f5f5;
      --muted: #8a8a8a;
      --accent: #ffffff;
      --blue: #38bdf8;
      --green: #10b981;
      --orange: #f97316;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px 16px 48px;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      line-height: 1.5;
    }
    .wrap { max-width: 1080px; margin: 0 auto; }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 24px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    h1 { margin: 0; font-size: 1.25rem; font-weight: 600; letter-spacing: -0.02em; }
    .sub { font-size: 0.82rem; color: var(--muted); }
    .controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    button, select, input {
      background: var(--card);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 7px 12px;
      font-size: 0.82rem;
    }
    button { cursor: pointer; font-weight: 500; }
    button:hover { border-color: rgba(255,255,255,0.35); }
    button.primary { background: #ffffff; color: #000000; border-color: #ffffff; font-weight: 600; }
    .auth-card {
      max-width: 440px;
      margin: 64px auto;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 24px;
    }
    .auth-card h2 { margin: 0 0 8px; font-size: 1.05rem; }
    .auth-card p { margin: 0 0 16px; color: var(--muted); font-size: 0.85rem; }
    .auth-row { display: flex; gap: 8px; }
    .auth-row input { flex: 1; font-size: 16px; }
    .err { color: #ef4444; font-size: 0.82rem; margin-top: 10px; min-height: 1.2em; }
    .grid { display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); margin-bottom: 18px; }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px;
    }
    .kpi-label { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
    .kpi-val { font-size: 1.7rem; font-weight: 700; margin: 4px 0 2px; font-variant-numeric: tabular-nums; }
    .kpi-sub { font-size: 0.76rem; color: var(--muted); }
    .panel-title { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin: 0 0 12px; }
    .chart-wrap { width: 100%; overflow-x: auto; margin-bottom: 18px; }
    .two-col { display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); margin-bottom: 14px; }
    .three-col { display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); }
    .row-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 6px 0; border-bottom: 1px solid rgba(255,255,255,0.06); font-size: 0.84rem; }
    .row-item:last-child { border-bottom: none; }
    .bar-bg { flex: 1; height: 6px; background: rgba(255,255,255,0.06); border-radius: 99px; overflow: hidden; margin: 0 8px; }
    .bar-fill { height: 100%; background: var(--blue); border-radius: 99px; }
    .bar-fill.green { background: var(--green); }
    .bar-fill.orange { background: var(--orange); }
    .legend-inline { display: flex; gap: 14px; font-size: 0.76rem; color: var(--muted); margin-bottom: 8px; flex-wrap: wrap; }
    .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 5px; }
    [hidden] { display: none !important; }
  </style>
</head>
<body>
  <div class="wrap">
    <div id="auth-view" class="auth-card">
      <h2>tjhansen.net Analytics</h2>
      <p>Enter your Worker <code>ADMIN_API_KEY</code> to view privacy-first traffic and Starlink Map usage metrics.</p>
      <form id="auth-form" class="auth-row">
        <input id="key-input" type="password" placeholder="ADMIN_API_KEY" autocomplete="current-password" required />
        <button type="submit" class="primary">Unlock</button>
      </form>
      <div id="auth-err" class="err"></div>
    </div>

    <div id="dash-view" hidden>
      <header>
        <div>
          <h1>tjhansen.net Analytics</h1>
          <div id="last-updated" class="sub">Loading...</div>
        </div>
        <div class="controls">
          <select id="range-select" aria-label="Time window">
            <option value="7">Last 7 days</option>
            <option value="30" selected>Last 30 days</option>
            <option value="90">Last 90 days</option>
          </select>
          <button id="btn-refresh" type="button">Refresh</button>
          <button id="btn-logout" type="button">Lock</button>
        </div>
      </header>

      <div id="kpis" class="grid"></div>

      <div class="card chart-wrap">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
          <h2 class="panel-title" style="margin:0;">Daily Views &amp; Unique Visitors</h2>
          <div class="legend-inline" style="margin:0;">
            <span><i class="dot" style="background:#38bdf8;"></i>Starlink Map Views</span>
            <span><i class="dot" style="background:#10b981;"></i>Portfolio Views</span>
            <span><i class="dot" style="background:#ffffff;"></i>Total Unique Visitors</span>
          </div>
        </div>
        <div id="daily-chart" style="margin-top:12px;"></div>
      </div>

      <div class="two-col">
        <div class="card">
          <h2 class="panel-title">Starlink Map Interactions</h2>
          <div id="map-usage-list"></div>
        </div>
        <div class="card">
          <h2 class="panel-title">Portfolio Interactions</h2>
          <div id="portfolio-usage-list"></div>
        </div>
      </div>

      <div class="three-col">
        <div class="card">
          <h2 class="panel-title">Top Countries (Unique Daily)</h2>
          <div id="countries-list"></div>
        </div>
        <div class="card">
          <h2 class="panel-title">Top Referrers (Unique Daily)</h2>
          <div id="referrers-list"></div>
        </div>
        <div class="card">
          <h2 class="panel-title">Devices (Unique Daily)</h2>
          <div id="devices-list"></div>
        </div>
      </div>
    </div>
  </div>

  <script>
    (function () {
      const STORAGE_KEY = 'starlink_admin_api_key';
      const authView = document.getElementById('auth-view');
      const dashView = document.getElementById('dash-view');
      const authForm = document.getElementById('auth-form');
      const keyInput = document.getElementById('key-input');
      const authErr = document.getElementById('auth-err');
      const rangeSel = document.getElementById('range-select');

      function esc(v) {
        return String(v ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
      }

      function renderBarList(elId, rows, fillClass) {
        const el = document.getElementById(elId);
        if (!el) return;
        if (!rows || rows.length === 0) {
          el.innerHTML = '<div class="sub">No recorded events yet.</div>';
          return;
        }
        const max = Math.max(1, ...rows.map(r => r.count));
        el.innerHTML = rows.map(r => {
          const pct = Math.round((r.count / max) * 100);
          return '<div class="row-item">' +
            '<span>' + esc(r.name) + '</span>' +
            '<div class="bar-bg"><div class="bar-fill ' + (fillClass || '') + '" style="width:' + pct + '%"></div></div>' +
            '<strong>' + Number(r.count).toLocaleString() + '</strong>' +
          '</div>';
        }).join('');
      }

      function renderChart(daily) {
        const host = document.getElementById('daily-chart');
        if (!host || !daily || daily.length === 0) return;
        const width = Math.max(620, daily.length * 22);
        const height = 190;
        const padL = 36, padR = 12, padT = 14, padB = 28;
        const chartW = width - padL - padR;
        const chartH = height - padT - padB;
        const maxVal = Math.max(1, ...daily.map(d => d.portfolioViews + d.mapViews));
        const barW = Math.max(6, (chartW / daily.length) * 0.65);

        let bars = '';
        let uniquePts = '';
        let labels = '';
        const stepLabel = daily.length > 35 ? 10 : daily.length > 14 ? 5 : 1;

        daily.forEach((d, i) => {
          const cx = padL + (i + 0.5) * (chartW / daily.length);
          const mapH = (d.mapViews / maxVal) * chartH;
          const portH = (d.portfolioViews / maxVal) * chartH;
          const yMap = padT + chartH - mapH;
          const yPort = yMap - portH;
          bars += '<rect x="' + (cx - barW / 2).toFixed(1) + '" y="' + yMap.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + mapH.toFixed(1) + '" fill="#38bdf8" rx="2"><title>' + esc(d.day) + ': ' + d.mapViews + ' map views</title></rect>';
          bars += '<rect x="' + (cx - barW / 2).toFixed(1) + '" y="' + yPort.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + portH.toFixed(1) + '" fill="#10b981" rx="2"><title>' + esc(d.day) + ': ' + d.portfolioViews + ' portfolio views</title></rect>';
          const totalU = d.portfolioUnique + d.mapUnique;
          const uY = padT + chartH - (totalU / maxVal) * chartH;
          uniquePts += (i === 0 ? '' : ' ') + cx.toFixed(1) + ',' + uY.toFixed(1);
          if (i % stepLabel === 0 || i === daily.length - 1) {
            labels += '<text x="' + cx.toFixed(1) + '" y="' + (height - 8) + '" text-anchor="middle" fill="#8a8a8a" font-size="10">' + esc(d.day.slice(5)) + '</text>';
          }
        });

        host.innerHTML =
          '<svg viewBox="0 0 ' + width + ' ' + height + '" style="width:100%;min-width:540px;height:190px;display:block;">' +
            '<line x1="' + padL + '" y1="' + (padT + chartH) + '" x2="' + (width - padR) + '" y2="' + (padT + chartH) + '" stroke="rgba(255,255,255,0.12)" />' +
            '<text x="' + (padL - 6) + '" y="' + (padT + 8) + '" text-anchor="end" fill="#8a8a8a" font-size="10">' + maxVal + '</text>' +
            '<text x="' + (padL - 6) + '" y="' + (padT + chartH) + '" text-anchor="end" fill="#8a8a8a" font-size="10">0</text>' +
            bars +
            '<polyline fill="none" stroke="#ffffff" stroke-width="2" points="' + uniquePts + '" />' +
            labels +
          '</svg>';
      }

      function renderData(data) {
        document.getElementById('last-updated').textContent =
          'Window: ' + data.windowDays + 'd · Updated ' + new Date(data.generatedAt).toLocaleString();

        const kpis = [
          { label: 'Total Page Views', val: data.totals.totalViews, sub: 'Today: ' + data.today.totalViews },
          { label: 'Unique Visitors (Sum Daily)', val: data.totals.totalUnique, sub: 'Today: ' + data.today.totalUnique },
          { label: 'Starlink Map Views', val: data.totals.mapViews, sub: data.totals.mapActions + ' map actions' },
          { label: 'Portfolio Views', val: data.totals.portfolioViews, sub: data.totals.portfolioActions + ' portfolio actions' }
        ];
        document.getElementById('kpis').innerHTML = kpis.map(k =>
          '<div class="card"><div class="kpi-label">' + esc(k.label) + '</div><div class="kpi-val">' +
          Number(k.val).toLocaleString() + '</div><div class="kpi-sub">' + esc(k.sub) + '</div></div>'
        ).join('');

        renderChart(data.daily);

        const mapRows = [
          { name: 'Hex Cells Inspected', count: data.mapUsage.cellInspects },
          { name: 'Address Searches', count: data.mapUsage.addressSearches },
          { name: 'Mobile Details Expanded', count: data.mapUsage.mobileDetailsExpands },
          { name: 'Theme Toggles', count: data.mapUsage.themeToggles },
          ...data.mapUsage.regionJumps.map(r => ({ name: 'Region Jump: ' + r.name, count: r.count })),
          ...data.mapUsage.cellTiers.map(t => ({ name: 'Tier Tapped: ' + t.name, count: t.count }))
        ];
        renderBarList('map-usage-list', mapRows, '');

        const portRows = [
          { name: 'Starlink Demo Modal Opens', count: data.portfolioUsage.demoOpens },
          { name: 'Explore Starlink Map Clicks', count: data.portfolioUsage.starlinkMapClicks },
          { name: 'Resume Opens', count: data.portfolioUsage.resumeClicks },
          { name: 'Email Copy Clicks', count: data.portfolioUsage.contactCopies },
          ...data.portfolioUsage.projectInspects.map(p => ({ name: 'Inspect Specs: ' + p.name, count: p.count })),
          ...data.portfolioUsage.outboundClicks.map(o => ({ name: 'Outbound: ' + o.name, count: o.count }))
        ];
        renderBarList('portfolio-usage-list', portRows, 'green');

        renderBarList('countries-list', data.countries, 'orange');
        renderBarList('referrers-list', data.referrers, '');
        renderBarList('devices-list', data.devices, 'green');
      }

      async function loadAnalytics(key) {
        authErr.textContent = '';
        try {
          const days = rangeSel.value || '30';
          const resp = await fetch('/api/analytics?days=' + encodeURIComponent(days), {
            headers: { 'Authorization': 'Bearer ' + key },
            cache: 'no-store'
          });
          if (resp.status === 401 || resp.status === 403) {
            sessionStorage.removeItem(STORAGE_KEY);
            authView.hidden = false;
            dashView.hidden = true;
            authErr.textContent = 'Invalid ADMIN_API_KEY.';
            return;
          }
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          const data = await resp.json();
          sessionStorage.setItem(STORAGE_KEY, key);
          authView.hidden = true;
          dashView.hidden = false;
          renderData(data);
        } catch (err) {
          authErr.textContent = 'Failed to fetch analytics: ' + (err && err.message ? err.message : err);
        }
      }

      authForm.addEventListener('submit', function (e) {
        e.preventDefault();
        const k = keyInput.value.trim();
        if (k) loadAnalytics(k);
      });

      rangeSel.addEventListener('change', function () {
        const k = sessionStorage.getItem(STORAGE_KEY);
        if (k) loadAnalytics(k);
      });

      document.getElementById('btn-refresh').addEventListener('click', function () {
        const k = sessionStorage.getItem(STORAGE_KEY);
        if (k) loadAnalytics(k);
      });

      document.getElementById('btn-logout').addEventListener('click', function () {
        sessionStorage.removeItem(STORAGE_KEY);
        keyInput.value = '';
        dashView.hidden = true;
        authView.hidden = false;
      });

      const saved = sessionStorage.getItem(STORAGE_KEY);
      if (saved) loadAnalytics(saved);
    })();
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:;"
    }
  });
}
