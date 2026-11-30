// CardBreakPro — shared helpers (loaded by owner, manager, breaker, sorter;
// also require()'d by the API/cron so server and client use the same math)
//
// One place for the things that used to be copied per page and drifted:
// the org timezone, "today", pay-period edges, clocked-hours math, paging
// past PostgREST's 1,000-row cap, and error capture. See AUDIT.md CQ-1.
(function (global) {
  'use strict';

  const DEFAULT_TZ = 'America/New_York';
  let _tz = DEFAULT_TZ;
  let _timeFormat = '12h';

  // ── timezone ────────────────────────────────────────────────────────────
  function pad(n) { return String(n).padStart(2, '0'); }

  function partsIn(date, tz) {
    const dtf = new Intl.DateTimeFormat('en-US', { timeZone: tz || _tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const out = {};
    dtf.formatToParts(date).forEach(p => { if (p.type !== 'literal') out[p.type] = parseInt(p.value, 10); });
    if (out.hour === 24) out.hour = 0;
    return out;
  }

  // Minutes to ADD to a UTC instant to get local wall time (EDT = -240).
  function tzOffsetMinutes(date, tz) {
    const p = partsIn(date, tz);
    return (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - date.getTime()) / 60000;
  }

  // 'YYYY-MM-DD' of an instant in the org zone.
  function dateInTz(date, tz) { const p = partsIn(date || new Date(), tz); return p.year + '-' + pad(p.month) + '-' + pad(p.day); }
  function todayIn(tz) { return dateInTz(new Date(), tz); }

  // ISO instant of local midnight at the start of dateStr (two passes for DST edges).
  function localMidnightISO(dateStr, tz) {
    const guess = new Date(dateStr + 'T00:00:00Z');
    let off = tzOffsetMinutes(guess, tz);
    let inst = new Date(guess.getTime() - off * 60000);
    const off2 = tzOffsetMinutes(inst, tz);
    if (off2 !== off) inst = new Date(guess.getTime() - off2 * 60000);
    return inst.toISOString();
  }
  // ISO instant of a local wall-clock time ('HH:MM[:SS]') on dateStr.
  function localTimeISO(dateStr, timeStr, tz) {
    const m = /^(\d{1,2}):(\d{2})/.exec(timeStr || '');
    const mins = m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : 0;
    return new Date(new Date(localMidnightISO(dateStr, tz)).getTime() + mins * 60000).toISOString();
  }
  // Exclusive end: midnight at the start of the day AFTER dateStr.
  function dayEndISO(dateStr, tz) {
    const d = new Date(dateStr + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1);
    return localMidnightISO(d.toISOString().slice(0, 10), tz);
  }
  function addDays(dateStr, n) { const d = new Date(dateStr + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

  // ── pay periods ─────────────────────────────────────────────────────────
  // Returns { from, to } as 'YYYY-MM-DD' (inclusive, org-local days) plus
  // fromISO / toISO instants (toISO is EXCLUSIVE) for timestamptz filters.
  function periodBounds(preset, opts) {
    opts = opts || {};
    const tz = opts.tz || _tz;
    const today = todayIn(tz);
    const t = new Date(today + 'T12:00:00Z');
    let from, to = today, label;
    if (preset === 'daily' || preset === 'today') { from = today; label = 'Today (' + today + ')'; }
    else if (preset === 'this_week' || preset === 'weekly') { from = addDays(today, -t.getUTCDay()); label = 'This Week (' + from + ' – ' + to + ')'; }
    else if (preset === 'last_two_weeks') { from = addDays(today, -13); label = 'Last 2 Weeks (' + from + ' – ' + to + ')'; }
    else if (preset === 'this_month' || preset === 'monthly') { from = today.slice(0, 8) + '01'; label = 'This Month (' + from + ' – ' + to + ')'; }
    else if (preset === 'last_month') {
      const y = t.getUTCFullYear(), m = t.getUTCMonth();
      const lm = new Date(Date.UTC(y, m - 1, 1)), lme = new Date(Date.UTC(y, m, 0));
      from = lm.toISOString().slice(0, 10); to = lme.toISOString().slice(0, 10);
      label = 'Last Month (' + from + ' – ' + to + ')';
    }
    else if (preset === 'all') { from = '2000-01-01'; label = 'All Time'; }
    else { from = opts.from || today; to = opts.to || today; label = 'Custom (' + from + ' – ' + to + ')'; }
    return { from, to, label, fromISO: localMidnightISO(from, tz), toISO: dayEndISO(to, tz) };
  }

  // ── clocked hours ───────────────────────────────────────────────────────
  // Hours of a shift that fall inside [fromISO, toISO). A shift that straddles
  // a period edge is prorated instead of dropped or double-counted.
  function hoursOverlap(shift, fromISO, toISO) {
    if (!shift || !shift.clocked_in_at || !shift.clocked_out_at) return 0;
    const a = Math.max(new Date(shift.clocked_in_at).getTime(), new Date(fromISO).getTime());
    const b = Math.min(new Date(shift.clocked_out_at).getTime(), new Date(toISO).getTime());
    return Math.max(0, (b - a) / 3600000);
  }
  function sumHours(shifts, fromISO, toISO) { return (shifts || []).reduce((s, x) => s + hoursOverlap(x, fromISO, toISO), 0); }
  function shiftHours(shift) { return (shift && shift.clocked_in_at && shift.clocked_out_at) ? Math.max(0, (new Date(shift.clocked_out_at) - new Date(shift.clocked_in_at)) / 3600000) : 0; }

  // Supabase filter for "shift overlaps the window": in < to AND out > from.
  function applyShiftWindow(q, fromISO, toISO) { return q.lt('clocked_in_at', toISO).gt('clocked_out_at', fromISO); }

  // ── money / misc ────────────────────────────────────────────────────────
  // Salary for a run: prorate the configured amount by how much of its period
  // the run covers (weekly salary × 4.3 for a month run, not × 1).
  function salaryForRange(amount, salaryPeriod, from, to) {
    amount = Number(amount) || 0;
    const days = Math.max(1, Math.round((new Date(to + 'T12:00:00Z') - new Date(from + 'T12:00:00Z')) / 86400000) + 1);
    const perDay = salaryPeriod === 'weekly' ? amount / 7
                 : salaryPeriod === 'biweekly' ? amount / 14
                 : salaryPeriod === 'monthly' ? amount / 30.4375
                 : amount / 7;
    return { total: perDay * days, days };
  }

  // ── soft-deleted (deactivated) users ───────────────────────────────────
  // A profile with deleted_at set has been deactivated by the owner: banned
  // server-side and no longer able to read/write anything org-scoped (see
  // migrations/016 — get_my_org_id() returns NULL for them), but a session
  // they already had open stays technically "logged in" client-side until
  // this check runs. Every page's auth bootstrap calls this right after
  // loading the profile; a true result means the caller must stop (the
  // sign-out + redirect already happened).
  function isDeactivated(profile) { return !!(profile && profile.deleted_at); }
  async function enforceActive(sb, profile) {
    if (!isDeactivated(profile)) return false;
    try { await sb.auth.signOut(); } catch (e) {}
    return true;
  }

  // ── inventory log ───────────────────────────────────────────────────────
  // inventory_log.quantity is always stored positive; the action carries the
  // sign. One rule for the owner/manager logs, the exports and the stock audit.
  const LOG_OUT_ACTIONS = { used: true, adjust_out: true };
  function logDelta(row) {
    const q = Math.abs(Number(row && row.quantity) || 0);
    return LOG_OUT_ACTIONS[row && row.action] ? -q : q;
  }
  const LOG_ACTION_LABELS = { initial: 'Initial', restock: 'Restock', used: 'Used', restored: 'Restored', adjust_in: 'Correction +', adjust_out: 'Correction −' };
  function logActionLabel(action) { return LOG_ACTION_LABELS[action] || (action || '—'); }

  // Atomic stock change through the adjust_stock RPC (migrations 013/014):
  // UPDATE … current_stock = current_stock + delta plus the log line, in one
  // statement. Tries the 5-arg signature (batch unit cost), then the 4-arg one,
  // and only if the function doesn't exist at all falls back to a
  // read-modify-write — still writing the log row, so nothing is ever unlogged.
  // Returns { stock, via } or { error }.
  async function adjustStock(sb, o) {
    const delta = Math.trunc(Number(o.delta) || 0);
    if (!delta) return { stock: null, skipped: true };
    const base = { p_product_id: o.productId, p_delta: delta, p_action: o.action || 'used', p_notes: o.notes || null };
    let r = await sb.rpc('adjust_stock', o.unitCost != null ? Object.assign({ p_unit_cost: o.unitCost }, base) : base);
    if (r.error && o.unitCost != null && isMissingSchema(r.error)) r = await sb.rpc('adjust_stock', base);
    if (!r.error) return { stock: r.data, via: 'rpc' };
    if (!isMissingSchema(r.error)) return { error: r.error };
    const { data: prod, error: readErr } = await sb.from('products').select('org_id,name,unit_cost,current_stock').eq('id', o.productId).maybeSingle();
    if (readErr || !prod) return { error: readErr || new Error('product not found') };
    const newStock = (Number(prod.current_stock) || 0) + delta;
    const { error: upErr } = await sb.from('products').update({ current_stock: newStock }).eq('id', o.productId);
    if (upErr) return { error: upErr };
    const { error: logErr } = await sb.from('inventory_log').insert({
      org_id: prod.org_id, product_id: o.productId, product_name: prod.name, action: o.action || 'used',
      quantity: Math.abs(delta), unit_cost: o.unitCost != null ? o.unitCost : prod.unit_cost, notes: o.notes || null
    });
    if (logErr) captureError(logErr, 'inventory_log insert (adjustStock fallback)');
    return { stock: newStock, via: 'fallback' };
  }

  async function pageAll(makeQuery, pageSize) {
    const PAGE = pageSize || 1000;
    let all = [], from = 0;
    while (true) {
      const { data, error } = await makeQuery().range(from, from + PAGE - 1);
      if (error) throw error;
      all = all.concat(data || []);
      if (!data || data.length < PAGE) break;
      from += PAGE;
    }
    return all;
  }

  function isMissingSchema(err) {
    if (!err) return false;
    return /^(42P01|42883|42703|PGRST202|PGRST204|PGRST205)$/.test(err.code || '') || /does not exist|could not find|schema cache/i.test(String(err.message || ''));
  }

  // Error sink: PostHog exception capture when analytics is loaded, console otherwise.
  function captureError(err, ctx) {
    try { console.error('[cbp]', ctx || '', err); } catch (e) {}
    try {
      if (global.posthog && typeof global.posthog.captureException === 'function') global.posthog.captureException(err, Object.assign({ where: ctx || '' }, {}));
      else if (typeof global.cbpTrack === 'function') global.cbpTrack('$exception', { $exception_message: String(err && err.message || err), $exception_type: err && err.name, where: ctx || '' });
    } catch (e) {}
  }

  // Load the org's timezone once per page. Tolerates the column not existing yet.
  async function loadOrgTz(sb, orgId) {
    try {
      const { data, error } = await sb.from('organizations').select('timezone').eq('id', orgId).maybeSingle();
      if (!error && data && data.timezone) { try { new Intl.DateTimeFormat('en-US', { timeZone: data.timezone }); _tz = data.timezone; } catch (e) {} }
    } catch (e) {}
    return _tz;
  }

  // Load the org's time-format preference (12h/24h) once per page. Tolerates
  // the column not existing yet (migrations/019) — defaults to 12h either way.
  async function loadOrgTimeFormat(sb, orgId) {
    try {
      const { data, error } = await sb.from('organizations').select('time_format').eq('id', orgId).maybeSingle();
      if (!error && data && data.time_format === '24h') _timeFormat = '24h';
    } catch (e) {}
    return _timeFormat;
  }

  // Formats either a full datetime (Date / ISO string) or a bare wall-clock
  // time ('HH:MM' or 'HH:MM:SS', e.g. shifts.scheduled_time) per the org's
  // time-format preference. One place so a 12h/24h toggle applies everywhere.
  function fmtTime(value) {
    if (!value) return '—';
    let d;
    if (value instanceof Date) d = value;
    else {
      const bare = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(value);
      d = bare ? new Date(1970, 0, 1, parseInt(bare[1], 10), parseInt(bare[2], 10)) : new Date(value);
    }
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: _timeFormat !== '24h' });
  }

  // Sort task lifecycle: sort (status) then ship (ship_status, migrations/020).
  // One place so the owner/manager Sorting tabs label + filter it the same way.
  function sortStage(task) {
    if (task.status === 'pending') return 'needs_sort';
    if (task.status === 'in_progress') return 'sorting';
    if (task.ship_status === 'in_progress') return 'shipping';
    if (task.ship_status === 'shipped') return 'shipped';
    return 'ready_to_ship';
  }
  const SORT_STAGE_BADGE = {
    needs_sort:    '<span class="badge badge-gray">Needs Sorting</span>',
    sorting:       '<span class="badge badge-yellow">Sorting</span>',
    ready_to_ship: '<span class="badge badge-blue">Ready to Ship</span>',
    shipping:      '<span class="badge badge-yellow">Shipping</span>',
    shipped:       '<span class="badge badge-green">Shipped</span>'
  };
  // Filter pills: all | pending (needs sorting) | in_progress (sorting or
  // shipping) | to_ship (sorted, waiting on a shipper) | completed (shipped)
  function sortFilterMatch(task, filter) {
    const st = sortStage(task);
    if (filter === 'pending') return st === 'needs_sort';
    if (filter === 'in_progress') return st === 'sorting' || st === 'shipping';
    if (filter === 'to_ship') return st === 'ready_to_ship';
    if (filter === 'completed') return st === 'shipped';
    return true;
  }

  // Leaderboard values: Revenue + Profit are money, Breaks is a count. Profit
  // can be negative (a breaker who lost money), so sign goes before the $ and
  // bars clamp at 0 instead of rendering a negative width.
  function lbIsMoney(cat) { return cat === 'revenue_generated' || cat === 'net_profit'; }
  function lbFmt(cat, v) {
    const n = parseFloat(v) || 0;
    if (!lbIsMoney(cat)) return Math.round(n).toLocaleString('en-US');
    const s = '$' + Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 0 });
    return n < 0 ? '-' + s : s;
  }
  function lbBarPct(v, max) { return max > 0 ? Math.max(0, Math.round((parseFloat(v) || 0) / max * 100)) : 0; }

  // ── Break type (migrations/022): Team / Condensed / Character-Player, read
  // from spots using the org's ranges. The DB trigger is the source of truth;
  // this mirrors it so the breaker sees the label live while typing.
  const BREAK_TYPES = { team: 'Team', condensed: 'Condensed', character: 'Character/Player' };
  const BREAK_TYPE_COLORS = { team: '#4f6ef7', condensed: '#f59e0b', character: '#a855f7' };
  let _breakRanges = { team_max: 60, condensed_max: 150 };
  async function loadBreakRanges(sb, orgId) {
    try {
      const { data, error } = await sb.from('organizations').select('break_team_max, break_condensed_max').eq('id', orgId).maybeSingle();
      if (!error && data && data.break_team_max && data.break_condensed_max) _breakRanges = { team_max: data.break_team_max, condensed_max: data.break_condensed_max };
    } catch (e) {}
    return _breakRanges;
  }
  function classifyBreak(spots, ranges) {
    const r = ranges || _breakRanges;
    const n = parseInt(spots, 10) || 0;
    if (n <= 0) return null;
    return n <= r.team_max ? 'team' : n <= r.condensed_max ? 'condensed' : 'character';
  }
  function breakTypeBadge(type, overridden) {
    if (!type || !BREAK_TYPES[type]) return '<span style="color:var(--muted);">—</span>';
    const c = BREAK_TYPE_COLORS[type];
    return '<span style="display:inline-block;padding:0.12rem 0.5rem;border-radius:100px;font-size:0.72rem;font-weight:700;white-space:nowrap;color:' + c + ';background:' + c + '1f;border:1px solid ' + c + '55;"' +
      (overridden ? ' title="Set by hand — not from spots"' : '') + '>' + BREAK_TYPES[type] + (overridden ? ' ✎' : '') + '</span>';
  }
  // streams.break_type_counts → colored chips "4 Team" "2 Condensed"; a stream
  // whose breaks had no spots entered says so instead of showing nothing
  function breakTypeChips(counts) {
    const keys = Object.keys(BREAK_TYPES).filter(function (k) { return counts && counts[k] > 0; });
    if (!keys.length) return '<span style="color:var(--muted);font-size:0.75rem;" title="No Spots Sold was entered for these breaks">No spots entered</span>';
    return keys.map(function (k) {
      const c = BREAK_TYPE_COLORS[k];
      return '<span style="display:inline-block;margin:0.1rem 0.25rem 0.1rem 0;padding:0.15rem 0.55rem;border-radius:100px;font-size:0.75rem;font-weight:700;white-space:nowrap;color:' + c + ';background:' + c + '1f;border:1px solid ' + c + '55;">' + counts[k] + ' ' + BREAK_TYPES[k] + '</span>';
    }).join('');
  }
  // streams.break_type_counts → "4 Team · 2 Condensed" ('' when none labeled)
  function breakTypeSummary(counts) {
    if (!counts) return '';
    return Object.keys(BREAK_TYPES).filter(function (k) { return counts[k] > 0; })
      .map(function (k) { return counts[k] + ' ' + BREAK_TYPES[k]; }).join(' · ');
  }

  // ── Sort/ship work in a date window ─────────────────────────────────────
  // One calculator for the sorter's My Stats and the owner's Sorting summary,
  // so both always show the same numbers. A sort counts on the day it was
  // finished (completed_at), a ship on the day it was shipped (shipped_at) —
  // credited to whoever did each step, so a stream sorted by X and shipped by
  // Y counts once for each. personId null = everyone.
  async function sortWorkStats(sb, orgId, personId, fromISO, toISO) {
    const COLS = 'id, stream_id, sorter_id, shipper_id, completed_at, shipped_at';
    const sortedQ = function () {
      let q = sb.from('sort_tasks').select(COLS).eq('org_id', orgId).eq('status', 'completed')
        .gte('completed_at', fromISO).lt('completed_at', toISO).order('completed_at', { ascending: false });
      return personId ? q.eq('sorter_id', personId) : q;
    };
    const shippedQ = function () {
      let q = sb.from('sort_tasks').select(COLS).eq('org_id', orgId).eq('ship_status', 'shipped')
        .gte('shipped_at', fromISO).lt('shipped_at', toISO).order('shipped_at', { ascending: false });
      return personId ? q.eq('shipper_id', personId) : q;
    };
    const both = await Promise.all([pageAll(sortedQ), pageAll(shippedQ)]);
    const sorted = both[0], shipped = both[1];

    const ids = Array.from(new Set(sorted.concat(shipped).map(function (t) { return t.stream_id; }).filter(Boolean)));
    const streamMap = {};
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await sb.from('streams').select('id, stream_key, break_date, break_count, break_type_counts')
        .eq('org_id', orgId).in('id', ids.slice(i, i + 100));
      if (error) throw error;
      (data || []).forEach(function (s) { streamMap[s.id] = s; });
    }

    function tally(tasks) {
      const out = { streams: 0, breaks: 0, types: { team: 0, condensed: 0, character: 0 }, untyped: 0 };
      tasks.forEach(function (t) {
        const s = streamMap[t.stream_id] || {};
        const counts = s.break_type_counts || {};
        let typed = 0;
        Object.keys(out.types).forEach(function (k) { const n = parseInt(counts[k], 10) || 0; out.types[k] += n; typed += n; });
        const total = Math.max(parseInt(s.break_count, 10) || 0, typed);
        out.streams++; out.breaks += total; out.untyped += total - typed;
      });
      return out;
    }

    // One row per stream: what this person (or anyone) did to it in the window
    const rowMap = {};
    sorted.forEach(function (t) { const r = rowMap[t.id] = rowMap[t.id] || { task: t, stream: streamMap[t.stream_id] || {} }; r.sortedAt = t.completed_at; });
    shipped.forEach(function (t) { const r = rowMap[t.id] = rowMap[t.id] || { task: t, stream: streamMap[t.stream_id] || {} }; r.shippedAt = t.shipped_at; });
    const rows = Object.keys(rowMap).map(function (k) { return rowMap[k]; })
      .sort(function (a, b) { return (b.shippedAt || b.sortedAt) > (a.shippedAt || a.sortedAt) ? 1 : -1; });

    return { sorted: tally(sorted), shipped: tally(shipped), rows: rows, sortedTasks: sorted, shippedTasks: shipped };
  }

  // Stat card for one side (Sorted / Shipped) of sortWorkStats
  function sortWorkCard(title, t, accent) {
    const typeLines = Object.keys(BREAK_TYPES).filter(function (k) { return t.types[k] > 0; }).map(function (k) {
      return '<div style="display:flex;justify-content:space-between;gap:1rem;font-size:0.88rem;padding:0.15rem 0;"><span style="color:' + BREAK_TYPE_COLORS[k] + ';font-weight:700;">' + BREAK_TYPES[k] + '</span><strong>' + t.types[k] + '</strong></div>';
    }).join('') + (t.untyped > 0 ? '<div style="display:flex;justify-content:space-between;gap:1rem;font-size:0.82rem;padding:0.15rem 0;color:var(--muted);" title="No Spots Sold was entered for these breaks"><span>No type (no spots entered)</span><strong>' + t.untyped + '</strong></div>' : '');
    return '<div style="flex:1;min-width:220px;border:1px solid var(--border);border-top:3px solid ' + accent + ';border-radius:10px;padding:0.9rem 1rem;">' +
      '<div style="font-size:0.7rem;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:var(--muted);margin-bottom:0.35rem;">' + title + '</div>' +
      '<div style="font-size:1.5rem;font-weight:900;margin-bottom:0.15rem;">' + t.breaks + ' break' + (t.breaks === 1 ? '' : 's') + '</div>' +
      '<div style="font-size:0.8rem;color:var(--muted);margin-bottom:0.55rem;">' + t.streams + ' stream' + (t.streams === 1 ? '' : 's') + '</div>' +
      (typeLines || '<div style="font-size:0.82rem;color:var(--muted);">Nothing in this range.</div>') +
    '</div>';
  }

  const US_TIMEZONES = [
    ['America/New_York', 'Eastern'], ['America/Chicago', 'Central'], ['America/Denver', 'Mountain'], ['America/Phoenix', 'Arizona (no DST)'],
    ['America/Los_Angeles', 'Pacific'], ['America/Anchorage', 'Alaska'], ['Pacific/Honolulu', 'Hawaii'],
    ['America/Toronto', 'Toronto'], ['America/Vancouver', 'Vancouver'], ['Europe/London', 'London'], ['Australia/Sydney', 'Sydney']
  ];

  global.CBP = {
    DEFAULT_TZ, US_TIMEZONES,
    get tz() { return _tz; }, setTz(tz) { if (tz) _tz = tz; },
    get timeFormat() { return _timeFormat; }, setTimeFormat(f) { if (f === '12h' || f === '24h') _timeFormat = f; },
    loadOrgTz, loadOrgTimeFormat, fmtTime, partsIn, tzOffsetMinutes, dateInTz, todayIn, localMidnightISO, localTimeISO, dayEndISO, addDays,
    periodBounds, hoursOverlap, sumHours, shiftHours, applyShiftWindow, salaryForRange,
    logDelta, logActionLabel, adjustStock,
    isDeactivated, enforceActive,
    pageAll, isMissingSchema, captureError,
    sortStage, SORT_STAGE_BADGE, sortFilterMatch,
    lbIsMoney, lbFmt, lbBarPct,
    BREAK_TYPES, BREAK_TYPE_COLORS, loadBreakRanges, classifyBreak, breakTypeBadge, breakTypeChips, breakTypeSummary,
    sortWorkStats, sortWorkCard,
    get breakRanges() { return _breakRanges; }
  };
})(typeof window !== 'undefined' ? window : module.exports);
