// CardBreakPro — Consolidated Features API (Prompt 12A)
// Handles all routes for: Chat, Leaderboard, Milestones, Templates, Sorter Splits, Goals
// Also absorbs: notify-stream-closed, notify-inventory-low (keeping function count at 11, under Vercel Hobby 12-limit)
//
// Routing via ?feature= and ?action= query params.
// vercel.json rewrites map pretty REST paths to these params.

const { createClient } = require('@supabase/supabase-js');
const { sendEmail }    = require('./send-email');
const APP_URL          = process.env.APP_URL || 'https://cardbreakpro.com';

// ─── Supabase service-role client ────────────────────────────────────────────
function makeSb() {
  return createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY
  );
}

// ─── Auth helper — returns { user, profile } or { err: { status, msg } } ─────
async function authenticate(req, sb) {
  const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
  if (!token) return { err: { status: 401, msg: 'Missing auth token' } };
  const { data: { user }, error } = await sb.auth.getUser(token);
  if (error || !user) return { err: { status: 401, msg: 'Invalid token' } };
  const { data: profile } = await sb.from('profiles')
    .select('id, org_id, role, display_name, deleted_at')
    .eq('id', user.id)
    .maybeSingle();
  if (!profile || !profile.org_id) return { err: { status: 401, msg: 'Profile not found' } };
  // Deactivated account: the owner banned this user (migrations/016). Their
  // access token can still be technically valid for a while — this uses the
  // service-role client, which bypasses RLS, so it's the one place that MUST
  // check deleted_at explicitly rather than rely on get_my_org_id() failing.
  if (profile.deleted_at) return { err: { status: 403, msg: 'This account has been deactivated' } };
  return { user, profile };
}

function fail(res, status, msg) { return res.status(status).json({ error: msg }); }

// Page past PostgREST's 1,000-row cap (AUDIT AB-1). makeQuery must return a fresh builder each call.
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
  return !!err && (/^(42P01|42883|42703|PGRST202|PGRST204|PGRST205)$/.test(err.code || '') || /does not exist|could not find|schema cache/i.test(String(err.message || '')));
}
// Insert notifications; if the ref_id column (migration 013) isn't there yet, retry without it.
async function insertNotifications(sb, rows) {
  if (!rows.length) return { error: null };
  let r = await sb.from('notifications').insert(rows);
  if (r.error && isMissingSchema(r.error) && rows.some(x => 'ref_id' in x)) {
    r = await sb.from('notifications').insert(rows.map(x => { const y = Object.assign({}, x); delete y.ref_id; return y; }));
  }
  return r;
}
function monthRange(year, month) {
  const start = year + '-' + String(month).padStart(2, '0') + '-01';
  const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);   // last day of month
  return { start, end };
}

// ─── Main dispatcher ──────────────────────────────────────────────────────────
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { feature, action } = req.query;
  const sb = makeSb();

  try {
    switch (feature) {
      case 'chat':          return await chatHandler(req, res, sb, action);
      case 'leaderboard':   return await leaderboardHandler(req, res, sb, action);
      case 'milestones':    return await milestonesHandler(req, res, sb, action);
      case 'goals':         return await goalsHandler(req, res, sb, action);
      case 'notify':        return await notifyHandler(req, res, sb, action);
      case 'analytics':     return await analyticsHandler(req, res, sb, action);
      case 'stats':         return await statsHandler(req, res, sb, action);
      case 'stream':        return await streamHandler(req, res, sb, action);
      case 'team':          return await teamHandler(req, res, sb, action);
      default:              return fail(res, 400, 'Unknown feature: ' + feature);
    }
  } catch (err) {
    console.error('features.js [' + feature + '/' + action + ']:', err);
    return fail(res, 500, err.message);
  }
};

// ═════════════════════════════════════════════════════════════════════════════
// CHAT
// ═════════════════════════════════════════════════════════════════════════════

// Role → which channel slugs are visible (owner intentionally excluded from role-specific chats)
const CHANNEL_VISIBILITY = {
  owner:   ['all_team'],
  manager: ['all_team'],
  breaker: ['all_team','breakers_only'],
  sorter:  ['all_team','sorters_only'],
};

// Default channels created for every new org
const DEFAULT_CHANNELS = [
  { slug: 'all_team',       name: '💬 Team Chat',     description: 'Everyone on the team.',                                  can_post_roles: ['owner','manager','breaker','sorter'], sort_order: 2 },
  { slug: 'breakers_only',  name: '🃏 Breaker Chat',  description: 'Breakers only.',                                         can_post_roles: ['breaker'], sort_order: 3 },
  { slug: 'sorters_only',   name: '📦 Sorter Chat',   description: 'Sorters only.',                                          can_post_roles: ['sorter'], sort_order: 4 },
];

async function chatHandler(req, res, sb, action) {
  const { err, profile } = await authenticate(req, sb);
  if (err) return fail(res, err.status, err.msg);

  // ── GET /api/chat/channels ─────────────────────────────────────────────────
  if (action === 'channels' && req.method === 'GET') {
    const allowedSlugs = CHANNEL_VISIBILITY[profile.role] || ['all_team'];

    // Check if org has any channels yet
    const { data: existing } = await sb.from('chat_channels')
      .select('id').eq('org_id', profile.org_id).limit(1);

    if (!existing || existing.length === 0) {
      // First time: seed all 4 default channels for this org
      await sb.from('chat_channels').insert(
        DEFAULT_CHANNELS.map(function(c) {
          return { org_id: profile.org_id, slug: c.slug, name: c.name, description: c.description, can_post_roles: c.can_post_roles, is_active: true };
        })
      );
    }

    const { data, error } = await sb.from('chat_channels')
      .select('*')
      .eq('org_id', profile.org_id)
      .eq('is_active', true)
      .in('slug', allowedSlugs)
      .order('created_at', { ascending: true });
    if (error) return fail(res, 500, error.message);
    return res.status(200).json({ channels: data || [] });
  }

  // ── GET/POST /api/chat/channels/:channelId/messages ────────────────────────
  if (action === 'messages') {
    const channelId = Array.isArray(req.query.channelId) ? req.query.channelId[0] : req.query.channelId;
    if (!channelId) return fail(res, 400, 'channelId required');

    // Verify channel belongs to this org and user can see it
    const { data: channel } = await sb.from('chat_channels')
      .select('id, slug, can_post_roles, org_id')
      .eq('id', channelId)
      .eq('org_id', profile.org_id)
      .eq('is_active', true)
      .maybeSingle();
    if (!channel) return fail(res, 404, 'Channel not found');

    const allowedSlugs = CHANNEL_VISIBILITY[profile.role] || [];
    if (!allowedSlugs.includes(channel.slug)) return fail(res, 403, 'Access denied to this channel');

    if (req.method === 'GET') {
      const limit  = Math.max(1, Math.min(parseInt(req.query.limit || '50', 10), 100));
      const before = req.query.before; // message id cursor

      let query = sb.from('chat_messages')
        .select(`
          id, created_at, channel_id, sender_id, content, is_deleted, deleted_at,
          sender:profiles!sender_id(id, display_name, role)
        `)
        .eq('channel_id', channelId)
        .order('created_at', { ascending: false })
        .limit(limit);

      if (before) {
        // Get created_at of the cursor message for keyset pagination
        const { data: cursorMsg } = await sb.from('chat_messages').select('created_at').eq('id', before).single();
        if (cursorMsg) query = query.lt('created_at', cursorMsg.created_at);
      }

      const { data: messages, error } = await query;
      if (error) return fail(res, 500, error.message);

      // Fetch reactions grouped by message
      const msgIds = (messages || []).map(m => m.id);
      let reactionMap = {};
      if (msgIds.length > 0) {
        const { data: reactions } = await sb.from('chat_reactions')
          .select('message_id, emoji, staff_id')
          .in('message_id', msgIds);
        for (const r of (reactions || [])) {
          if (!reactionMap[r.message_id]) reactionMap[r.message_id] = {};
          if (!reactionMap[r.message_id][r.emoji]) reactionMap[r.message_id][r.emoji] = { count: 0, reacted: false };
          reactionMap[r.message_id][r.emoji].count++;
          if (r.staff_id === profile.id) reactionMap[r.message_id][r.emoji].reacted = true;
        }
      }

      const enriched = (messages || []).map(m => ({
        ...m,
        content: m.is_deleted ? '[deleted]' : m.content,
        reactions: reactionMap[m.id] || {}
      }));

      // Update read status
      await sb.from('chat_read_status')
        .upsert({ channel_id: channelId, staff_id: profile.id, last_read_at: new Date().toISOString() }, { onConflict: 'channel_id,staff_id' });

      return res.status(200).json({ messages: enriched });
    }

    if (req.method === 'POST') {
      const { content } = req.body || {};
      if (!content || typeof content !== 'string' || content.trim().length === 0) return fail(res, 400, 'content required');
      if (content.length > 2000) return fail(res, 400, 'content exceeds 2000 character limit');

      // Verify role is in can_post_roles
      if (!channel.can_post_roles.includes(profile.role)) {
        return fail(res, 403, 'Your role cannot post in this channel');
      }

      const { data: msg, error } = await sb.from('chat_messages')
        .insert({ channel_id: channelId, sender_id: profile.id, content: content.trim() })
        .select(`id, created_at, channel_id, sender_id, content, is_deleted,
                 sender:profiles!sender_id(id, display_name, role)`)
        .single();
      if (error) return fail(res, 500, error.message);
      return res.status(201).json({ message: msg });
    }

    return fail(res, 405, 'Method not allowed');
  }

  // ── POST /api/chat/messages/:messageId/reactions ───────────────────────────
  if (action === 'reactions' && req.method === 'POST') {
    const { emoji, message_id: bodyMessageId } = req.body || {};
    const messageId = req.query.messageId || bodyMessageId;
    if (!messageId) return fail(res, 400, 'messageId required');
    const ALLOWED_EMOJI = ['👍','🔥','💰','✅'];
    if (!ALLOWED_EMOJI.includes(emoji)) return fail(res, 400, 'emoji must be one of: 👍 🔥 💰 ✅');

    // Verify message is in this org
    const { data: msg } = await sb.from('chat_messages')
      .select('id, channel:chat_channels!channel_id(org_id)')
      .eq('id', messageId)
      .maybeSingle();
    if (!msg || msg.channel?.org_id !== profile.org_id) return fail(res, 404, 'Message not found');

    // Toggle: remove if exists, add if not
    const { data: existing } = await sb.from('chat_reactions')
      .select('id')
      .eq('message_id', messageId)
      .eq('staff_id', profile.id)
      .eq('emoji', emoji)
      .maybeSingle();

    if (existing) {
      await sb.from('chat_reactions').delete().eq('id', existing.id);
    } else {
      await sb.from('chat_reactions').insert({ message_id: messageId, staff_id: profile.id, emoji });
    }

    // Return updated reaction counts for this message
    const { data: reactions } = await sb.from('chat_reactions')
      .select('emoji, staff_id')
      .eq('message_id', messageId);
    const counts = {};
    for (const r of (reactions || [])) {
      if (!counts[r.emoji]) counts[r.emoji] = { count: 0, reacted: false };
      counts[r.emoji].count++;
      if (r.staff_id === profile.id) counts[r.emoji].reacted = true;
    }
    return res.status(200).json({ reactions: counts, added: !existing });
  }

  // ── GET /api/chat/unread-counts ────────────────────────────────────────────
  if (action === 'unread' && req.method === 'GET') {
    const allowedSlugs = CHANNEL_VISIBILITY[profile.role] || [];

    const { data: channels } = await sb.from('chat_channels')
      .select('id, slug')
      .eq('org_id', profile.org_id)
      .eq('is_active', true)
      .in('slug', allowedSlugs);

    const { data: readStatuses } = await sb.from('chat_read_status')
      .select('channel_id, last_read_at')
      .eq('staff_id', profile.id);

    const readMap = {};
    for (const rs of (readStatuses || [])) readMap[rs.channel_id] = rs.last_read_at;

    const counts = {};
    for (const ch of (channels || [])) {
      const lastRead = readMap[ch.id] || null;
      let query = sb.from('chat_messages').select('id', { count: 'exact', head: true })
        .eq('channel_id', ch.id).eq('is_deleted', false);
      if (lastRead) query = query.gt('created_at', lastRead);
      const { count } = await query;
      counts[ch.id] = count || 0;
    }
    return res.status(200).json({ unread: counts });
  }

  return fail(res, 400, 'Unknown chat action: ' + action);
}

// ═════════════════════════════════════════════════════════════════════════════
// LEADERBOARD
// ═════════════════════════════════════════════════════════════════════════════

async function leaderboardHandler(req, res, sb, action) {
  const { err, profile } = await authenticate(req, sb);
  if (err) return fail(res, err.status, err.msg);

  // ── GET /api/leaderboard ───────────────────────────────────────────────────
  if (action === 'get' && req.method === 'GET') {
    const { data: settings } = await sb.from('leaderboard_settings')
      .select('*').eq('org_id', profile.org_id).maybeSingle();

    if (profile.role === 'breaker' && settings && !settings.visible_to_breakers)
      return fail(res, 403, 'Leaderboard not visible to breakers');
    if (profile.role === 'sorter' && (!settings || !settings.visible_to_sorters))
      return fail(res, 403, 'Leaderboard not visible to sorters');

    const now = new Date();
    // Accept both year/month (frontend) and period_year/period_month (legacy)
    const year  = parseInt(req.query.year  || req.query.period_year  || now.getFullYear(), 10);
    const month = parseInt(req.query.month || req.query.period_month || (now.getMonth() + 1), 10);
    const VALID_CATS = ['breaks_completed', 'revenue_generated', 'net_profit'];
    // visible_categories is what STAFF see — owners/managers already see
    // profit everywhere else, so hiding a tab from them only hides it from staff.
    const rawCats = settings?.visible_categories || VALID_CATS;
    const staffCategories = rawCats.filter(function(c) { return VALID_CATS.includes(c); });
    if (!staffCategories.length) staffCategories.push(...VALID_CATS);
    const visibleCategories = ['owner', 'manager'].includes(profile.role) ? VALID_CATS.slice() : staffCategories;
    // A tab the owner just hid falls back to the first visible one instead of
    // erroring — pages read `category` back from the response.
    const category = visibleCategories.includes(req.query.category) ? req.query.category : visibleCategories[0];

    // Profit is always computed live from breaks: per-break net_profit is
    // re-synced when a stream's final sales are edited, so a stored snapshot
    // would go stale. Breaks/Revenue use snapshots when they exist.
    let rows = [], error = null;
    if (category !== 'net_profit') {
      ({ data: rows, error } = await sb.from('leaderboard_snapshots')
        .select('staff_id, value, rank, staff:profiles!staff_id(id, display_name, role)')
        .eq('org_id', profile.org_id)
        .eq('period_year', year)
        .eq('period_month', month)
        .eq('category', category)
        .order('value', { ascending: false })
        .limit(20));
    }

    if (error) return fail(res, 500, error.message);

    // ── Live fallback: if no snapshots, compute from breaks table ─────────────
    // Bucketed by break_date (the stream's business day) like the rest of the
    // app — not by created_at in the server's UTC month.
    if (!rows || rows.length === 0) {
      const { start: monthStart, end: monthEnd } = monthRange(year, month);

      const { data: breakers } = await sb.from('profiles')
        .select('id, display_name, role')
        .eq('org_id', profile.org_id)
        .in('role', ['breaker', 'breaker/manager']);

      // One paged query for the whole month, then aggregate per breaker
      const monthBreaks = await pageAll(() => sb.from('breaks').select('breaker_id, revenue, net_profit')
        .eq('org_id', profile.org_id).gte('break_date', monthStart).lte('break_date', monthEnd));
      const agg = {};
      for (const b of monthBreaks) {
        if (!b.breaker_id) continue;
        const a = agg[b.breaker_id] = agg[b.breaker_id] || { count: 0, revenue: 0, profit: 0 };
        a.count++; a.revenue += parseFloat(b.revenue) || 0; a.profit += parseFloat(b.net_profit) || 0;
      }
      const computed = [];
      for (const breaker of (breakers || [])) {
        const a = agg[breaker.id] || { count: 0, revenue: 0, profit: 0 };
        const value = category === 'breaks_completed' ? a.count : category === 'net_profit' ? Math.round(a.profit * 100) / 100 : a.revenue;
        // Profit ranks everyone who broke this month — including a breaker who lost money
        if (category === 'net_profit' ? a.count > 0 : value > 0) computed.push({ staff_id: breaker.id, display_name: breaker.display_name, role: breaker.role, value });
      }

      computed.sort((a, b) => b.value - a.value);
      const entries = computed.slice(0, 20).map((e, i) => ({ ...e, rank: i + 1 }));
      const myEntry = entries.find(e => e.staff_id === profile.id);
      return res.status(200).json({
        entries,
        visible_categories: visibleCategories,
        period: { year, month },
        category,
        my_rank: myEntry || null
      });
    }

    // Flatten staff join and assign rank
    const entries = (rows || []).map((r, i) => ({
      staff_id: r.staff_id,
      display_name: r.staff?.display_name || '?',
      role: r.staff?.role || '',
      value: r.value,
      rank: r.rank || (i + 1)
    }));

    const myEntry = entries.find(e => e.staff_id === profile.id);
    return res.status(200).json({
      entries,
      visible_categories: visibleCategories,
      period: { year, month },
      category,
      my_rank: myEntry || null
    });
  }

  // ── GET/PATCH /api/leaderboard/settings ───────────────────────────────────
  if (action === 'settings') {
    if (!['owner'].includes(profile.role)) return fail(res, 403, 'Owner only');

    if (req.method === 'GET') {
      const { data, error } = await sb.from('leaderboard_settings')
        .select('*').eq('org_id', profile.org_id).maybeSingle();
      if (error) return fail(res, 500, error.message);
      return res.status(200).json({ settings: data });
    }

    if (req.method === 'PATCH') {
      const { visible_to_breakers, visible_to_sorters, visible_categories } = req.body || {};
      const updates = { updated_at: new Date().toISOString() };
      if (typeof visible_to_breakers === 'boolean') updates.visible_to_breakers = visible_to_breakers;
      if (typeof visible_to_sorters  === 'boolean') updates.visible_to_sorters  = visible_to_sorters;
      if (Array.isArray(visible_categories)) {
        const cats = visible_categories.filter(function (c) { return ['breaks_completed', 'revenue_generated', 'net_profit'].includes(c); });
        if (!cats.length) return fail(res, 400, 'Select at least one category');
        updates.visible_categories = cats;
      }

      // Upsert — an org that never saved settings has no row, and a plain
      // update matched nothing and failed the save.
      const { data, error } = await sb.from('leaderboard_settings')
        .upsert(Object.assign({ org_id: profile.org_id }, updates), { onConflict: 'org_id' }).select('*').single();
      if (error) return fail(res, 500, error.message);
      return res.status(200).json({ settings: data });
    }

    return fail(res, 405, 'Method not allowed');
  }

  return fail(res, 400, 'Unknown leaderboard action: ' + action);
}

// ═════════════════════════════════════════════════════════════════════════════
// MILESTONES
// ═════════════════════════════════════════════════════════════════════════════

async function milestonesHandler(req, res, sb, action) {
  const { err, profile } = await authenticate(req, sb);
  if (err) return fail(res, err.status, err.msg);

  // ── GET/POST /api/milestones ───────────────────────────────────────────────
  if (action === 'milestones') {
    if (req.method === 'GET') {
      // All system milestones + this org's custom milestones
      const { data: defs, error } = await sb.from('milestone_definitions')
        .select('*')
        .or(`org_id.is.null,org_id.eq.${profile.org_id}`)
        .eq('is_active', true)
        .order('display_order', { ascending: true });
      if (error) return fail(res, 500, error.message);

      // Which ones has the requesting user earned?
      const { data: earned } = await sb.from('staff_milestones')
        .select('milestone_id, awarded_at')
        .eq('staff_id', profile.id);

      const earnedSet = new Set((earned || []).map(e => e.milestone_id));
      const earnedMap = {};
      for (const e of (earned || [])) earnedMap[e.milestone_id] = e.awarded_at;

      // Auto-check automatic milestones against existing performance data
      const automaticUnawarded = (defs || []).filter(function(d) {
        return d.trigger_type === 'automatic' && !earnedSet.has(d.id) && d.trigger_metric && d.trigger_value != null;
      });

      if (automaticUnawarded.length > 0) {
        const neededMetrics = new Set(automaticUnawarded.map(function(d) { return d.trigger_metric; }));
        const metricValues = {};

        if (neededMetrics.has('breaks_completed')) {
          const { count } = await sb.from('breaks')
            .select('id', { count: 'exact', head: true })
            .eq('breaker_id', profile.id)
            .eq('org_id', profile.org_id);
          metricValues.breaks_completed = count || 0;
        }
        if (neededMetrics.has('revenue_generated') || neededMetrics.has('streak_days')) {
          const rows = await pageAll(() => sb.from('breaks').select('revenue, break_date').eq('breaker_id', profile.id).eq('org_id', profile.org_id));
          metricValues.revenue_generated = rows.reduce(function(s, b) { return s + (parseFloat(b.revenue) || 0); }, 0);
          metricValues.streak_days = longestStreak(rows.map(function (b) { return b.break_date; }));
        }
        // commission_earned has no source column on breaks — never awardable; leave undefined so it's skipped

        const toAward = automaticUnawarded.filter(function(d) {
          return metricValues[d.trigger_metric] !== undefined && metricValues[d.trigger_metric] >= d.trigger_value;
        });

        if (toAward.length > 0) {
          const now = new Date().toISOString();
          const { data: newAwards } = await sb.from('staff_milestones')
            .upsert(
              toAward.map(function(d) {
                return { staff_id: profile.id, milestone_id: d.id, org_id: profile.org_id, awarded_at: now };
              }),
              { onConflict: 'staff_id,milestone_id', ignoreDuplicates: true }
            )
            .select('milestone_id, awarded_at');
          for (const a of (newAwards || [])) {
            earnedSet.add(a.milestone_id);
            earnedMap[a.milestone_id] = a.awarded_at;
          }
        }
      }

      return res.status(200).json({
        milestones: (defs || []).map(d => ({
          ...d,
          earned: earnedSet.has(d.id),
          earned_at: earnedMap[d.id] || null
        }))
      });
    }

    if (req.method === 'POST') {
      if (profile.role !== 'owner') return fail(res, 403, 'Owner only');
      const { name, description, badge_icon, badge_color, trigger_type, trigger_metric, trigger_value, display_order } = req.body || {};
      if (!name || !description || !badge_icon || !badge_color || !trigger_type) {
        return fail(res, 400, 'name, description, badge_icon, badge_color, trigger_type required');
      }
      if (typeof name !== 'string' || name.length > 100) return fail(res, 400, 'name must be under 100 characters');
      if (typeof description !== 'string' || description.length > 500) return fail(res, 400, 'description must be under 500 characters');
      if (typeof badge_icon !== 'string' || badge_icon.length > 20) return fail(res, 400, 'badge_icon must be under 20 characters');
      if (!/^#[0-9a-fA-F]{3,8}$/.test(badge_color)) return fail(res, 400, 'badge_color must be a valid hex color (e.g. #4f6ef7)');
      if (!['manual','automatic'].includes(trigger_type)) return fail(res, 400, 'trigger_type must be manual or automatic');
      if (trigger_type === 'automatic' && !trigger_metric) return fail(res, 400, 'trigger_metric required for automatic milestones');
      if (trigger_type === 'automatic' && !['breaks_completed','revenue_generated'].includes(trigger_metric)) {
        return fail(res, 400, 'trigger_metric must be breaks_completed or revenue_generated');
      }
      if (trigger_value != null) {
        const tv = parseFloat(trigger_value);
        if (isNaN(tv) || tv < 0 || tv > 9999999) return fail(res, 400, 'trigger_value must be a number between 0 and 9,999,999');
      }

      const { data, error } = await sb.from('milestone_definitions')
        .insert({
          org_id: profile.org_id, name, description, badge_icon, badge_color,
          trigger_type, trigger_metric: trigger_metric || null,
          trigger_value: trigger_value != null ? trigger_value : null,
          display_order: display_order || 0
        })
        .select('*').single();
      if (error) return fail(res, 500, error.message);
      return res.status(201).json({ milestone: data });
    }

    return fail(res, 405, 'Method not allowed');
  }

  // ── GET /api/milestones/staff/:staffId ────────────────────────────────────
  if (action === 'staff' && req.method === 'GET') {
    const staffId = req.query.staffId;
    if (!staffId) return fail(res, 400, 'staffId required');

    // Accessible by owner, manager, or the staff member themselves
    if (!['owner','manager'].includes(profile.role) && profile.id !== staffId) {
      return fail(res, 403, 'Access denied');
    }
    // Verify target staff is in same org
    const { data: targetProfile } = await sb.from('profiles')
      .select('id, display_name, role').eq('id', staffId).eq('org_id', profile.org_id).maybeSingle();
    if (!targetProfile) return fail(res, 404, 'Staff member not found in your organization');

    const { data, error } = await sb.from('staff_milestones')
      .select(`id, awarded_at, awarded_by,
               milestone:milestone_definitions!milestone_id(id, name, description, badge_icon, badge_color, trigger_type)`)
      .eq('staff_id', staffId)
      .eq('org_id', profile.org_id)
      .order('awarded_at', { ascending: false });
    if (error) return fail(res, 500, error.message);
    return res.status(200).json({ staff: targetProfile, milestones: data || [] });
  }

  // ── POST /api/milestones/award ─────────────────────────────────────────────
  if (action === 'award' && req.method === 'POST') {
    if (profile.role !== 'owner') return fail(res, 403, 'Owner only');
    const { milestone_id, staff_id } = req.body || {};
    if (!milestone_id || !staff_id) return fail(res, 400, 'milestone_id and staff_id required');

    // Verify staff is in same org
    const { data: targetProfile } = await sb.from('profiles')
      .select('id').eq('id', staff_id).eq('org_id', profile.org_id).maybeSingle();
    if (!targetProfile) return fail(res, 404, 'Staff member not found in your organization');

    // Check if already earned
    const { data: existing } = await sb.from('staff_milestones')
      .select('id').eq('staff_id', staff_id).eq('milestone_id', milestone_id).maybeSingle();
    if (existing) return res.status(409).json({ error: 'Milestone already awarded to this staff member' });

    const { data, error } = await sb.from('staff_milestones')
      .insert({ staff_id, milestone_id, awarded_by: profile.id, org_id: profile.org_id })
      .select('*').single();
    if (error) return fail(res, 500, error.message);

    // Fetch milestone details for notification
    const { data: milestoneDef } = await sb.from('milestone_definitions')
      .select('name, badge_icon').eq('id', milestone_id).maybeSingle();

    // In-app notification to the recipient
    await sb.from('notifications').insert({
      organization_id: profile.org_id,
      user_id: staff_id,
      type: 'milestone_awarded',
      title: milestoneDef?.badge_icon + ' Milestone Unlocked: ' + (milestoneDef?.name || 'Achievement'),
      body: 'Your owner awarded you a milestone. Check your profile to see your badge.',
      action_url: APP_URL + '/break'
    }).catch(() => {});

    return res.status(201).json({ awarded: data });
  }

  return fail(res, 400, 'Unknown milestones action: ' + action);
}

// (Sorter splits removed 2026-09 — sorters are paid hourly; see AUDIT.md BL-1/BL-8.)

// ═════════════════════════════════════════════════════════════════════════════
// MONTHLY GOALS
// ═════════════════════════════════════════════════════════════════════════════

async function goalsHandler(req, res, sb, action) {
  const { err, profile } = await authenticate(req, sb);
  if (err) return fail(res, err.status, err.msg);

  // ── GET/POST /api/goals ────────────────────────────────────────────────────
  if (action === 'goals') {
    if (req.method === 'GET') {
      const now = new Date();
      const year  = parseInt(req.query.year  || now.getFullYear(), 10);
      const month = parseInt(req.query.month || (now.getMonth() + 1), 10);

      let query = sb.from('monthly_goals')
        .select('*')
        .eq('org_id', profile.org_id)
        .eq('goal_year', year)
        .eq('goal_month', month);

      // Non-owners/managers only see: visible goals OR their own individual goals
      if (!['owner','manager'].includes(profile.role)) {
        query = query.or(`is_visible_to_all.eq.true,staff_id.eq.${profile.id}`);
      }

      const { data, error } = await query.order('created_at', { ascending: true });
      if (error) return fail(res, 500, error.message);
      return res.status(200).json({ goals: data || [] });
    }

    if (req.method === 'POST') {
      if (profile.role !== 'owner') return fail(res, 403, 'Owner only');
      const { goal_type, target_value, staff_id, goal_year, goal_month, is_visible_to_all } = req.body || {};
      if (!goal_type || target_value == null) return fail(res, 400, 'goal_type and target_value required');
      const VALID_GOAL_TYPES = ['organization_revenue', 'individual_breaks', 'individual_revenue'];
      const isCustom = typeof goal_type === 'string' && goal_type.startsWith('custom:');
      if (!VALID_GOAL_TYPES.includes(goal_type) && !isCustom) return fail(res, 400, 'Invalid goal_type');
      if (isCustom && goal_type.slice(7).trim().length === 0) return fail(res, 400, 'Custom goal name cannot be empty');
      if (isCustom && goal_type.length > 110) return fail(res, 400, 'Custom goal name too long');
      const tv = parseFloat(target_value);
      if (isNaN(tv) || tv < 0 || tv > 9999999) return fail(res, 400, 'target_value must be a number between 0 and 9,999,999');

      const now = new Date();
      const year  = parseInt(goal_year  || now.getFullYear(), 10);
      const month = parseInt(goal_month || (now.getMonth() + 1), 10);
      if (isNaN(year) || year < 2020 || year > 2099) return fail(res, 400, 'Invalid goal_year');
      if (isNaN(month) || month < 1 || month > 12) return fail(res, 400, 'Invalid goal_month');

      // Upsert via delete + insert to handle the nullable unique constraint cleanly
      const matchQuery = sb.from('monthly_goals')
        .select('id').eq('org_id', profile.org_id)
        .eq('goal_year', year).eq('goal_month', month).eq('goal_type', goal_type);
      const matched = staff_id
        ? await matchQuery.eq('staff_id', staff_id).maybeSingle()
        : await matchQuery.is('staff_id', null).maybeSingle();

      const payload = {
        org_id: profile.org_id, goal_type, target_value: tv,
        staff_id: staff_id || null, goal_year: year, goal_month: month,
        is_visible_to_all: is_visible_to_all !== false,
        created_by: profile.id, updated_at: new Date().toISOString()
      };

      let data, error;
      if (matched.data?.id) {
        ({ data, error } = await sb.from('monthly_goals')
          .update({ target_value: payload.target_value, is_visible_to_all: payload.is_visible_to_all, updated_at: payload.updated_at })
          .eq('id', matched.data.id).select('*').single());
      } else {
        ({ data, error } = await sb.from('monthly_goals').insert(payload).select('*').single());
      }

      if (error) return fail(res, 500, error.message);
      return res.status(201).json({ goal: data });
    }

    return fail(res, 405, 'Method not allowed');
  }

  // ── DELETE /api/goals/:id ──────────────────────────────────────────────────
  if (action === 'manage') {
    if (profile.role !== 'owner') return fail(res, 403, 'Owner only');
    if (req.method !== 'DELETE') return fail(res, 405, 'Method not allowed');
    const id = req.query.id;
    if (!id) return fail(res, 400, 'id required');

    const { data: goal } = await sb.from('monthly_goals')
      .select('id').eq('id', id).eq('org_id', profile.org_id).maybeSingle();
    if (!goal) return fail(res, 404, 'Goal not found');

    const { error } = await sb.from('monthly_goals').delete().eq('id', id);
    if (error) return fail(res, 500, error.message);
    return res.status(200).json({ ok: true });
  }

  return fail(res, 400, 'Unknown goals action: ' + action);
}

// ═════════════════════════════════════════════════════════════════════════════
// NOTIFY (absorbed from notify-stream-closed.js + notify-inventory-low.js)
// ═════════════════════════════════════════════════════════════════════════════

async function notifyHandler(req, res, sb, action) {
  if (req.method !== 'POST') return fail(res, 405, 'Method not allowed');

  const { err, profile } = await authenticate(req, sb);
  if (err) return fail(res, err.status, err.msg);

  // ── POST /api/notify-stream-closed ────────────────────────────────────────
  if (action === 'stream-closed') {
    const { stream_id, stream_key: rawStreamKey, break_count } = req.body || {};
    const org_id = profile.org_id;
    if (!rawStreamKey) return fail(res, 400, 'stream_key required');
    // Strip any HTML from user-supplied stream_key before embedding in notifications/emails
    const stream_key = String(rawStreamKey).replace(/<[^>]*>/g, '').slice(0, 100);

    const { data: sorters } = await sb.from('profiles')
      .select('id, display_name').eq('org_id', org_id).eq('role', 'sorter');

    // Update goal progress regardless of whether there are sorters
    if (stream_id) {
      await updateGoalProgress(sb, org_id).catch(e => console.error('updateGoalProgress error:', e.message));
      const newlyEarned = await updateLeaderboardOnStreamClose(sb, stream_id, org_id).catch(e => { console.error('updateLeaderboard error:', e.message); return []; });
      if (newlyEarned && newlyEarned.length > 0) {
        await checkMilestoneTriggers(sb, newlyEarned, org_id).catch(e => console.error('checkMilestones error:', e.message));
      }
    }

    if (!sorters || sorters.length === 0) return res.status(200).json({ sent: 0, reason: 'no sorters' });

    const sortUrl  = APP_URL + '/sorter';
    const breaks   = parseInt(break_count, 10) || 0;
    const breakWord = breaks === 1 ? 'break needs' : 'breaks need';
    const title    = 'New stream ready to sort';
    const body     = `${stream_key} just closed. ${breaks} ${breakWord} sorting. Oldest stream is always first in your queue.`;
    let sent = 0;

    // Batched: one prefs query, one bulk notification insert, then emails.
    // (Was one prefs query + one insert + one admin lookup per sorter, in series.)
    const { data: prefRows } = await sb.from('notification_preferences').select('*').in('user_id', sorters.map(s => s.id));
    const prefsBy = {}; (prefRows || []).forEach(p => { prefsBy[p.user_id] = p; });
    const inserts = [], emailTo = [];
    for (const sorter of sorters) {
      const prefs = prefsBy[sorter.id];
      const inApp  = prefs ? prefs.in_app_notifications_enabled : true;
      const email  = prefs ? prefs.email_notifications_enabled  : true;
      const closed = prefs ? prefs.notify_stream_closed         : true;
      if (!closed) continue;
      if (inApp) inserts.push({ organization_id: org_id, user_id: sorter.id, type: 'stream_closed', title, body, action_url: sortUrl, ref_id: stream_id || null });
      if (email) emailTo.push(sorter);
      sent++;
    }
    const ins = await insertNotifications(sb, inserts);
    if (ins.error) console.error('stream-closed notifications insert failed:', ins.error.message);
    for (const sorter of emailTo) {
      try {
        const { data: authUser } = await sb.auth.admin.getUserById(sorter.id);
        const toEmail = authUser?.user?.email;
        if (!toEmail) continue;
        const firstName = (sorter.display_name || '').split(' ')[0] || 'there';
        await sendEmail({ to: toEmail, subject: `New stream ready to sort — ${stream_key}`, html: buildStreamClosedHtml(firstName, stream_key, breaks, sortUrl), text: buildStreamClosedText(firstName, stream_key, breaks, sortUrl) });
      } catch (e) { console.error('Email error (stream closed):', e.message); }
    }

    return res.status(200).json({ sent });
  }

  // ── POST /api/notify-inventory-low ────────────────────────────────────────
  if (action === 'inventory-low') {
    const { products } = req.body || {};
    const org_id = profile.org_id;
    if (!Array.isArray(products) || products.length === 0) {
      return fail(res, 400, 'products[] required');
    }
    const LOW_THRESHOLD = 3;
    const lowProducts = products.filter(p => p.current_stock <= LOW_THRESHOLD);
    if (lowProducts.length === 0) return res.status(200).json({ sent: 0 });

    const { data: recipients } = await sb.from('profiles')
      .select('id, display_name, role').eq('org_id', org_id).in('role', ['owner','manager']);
    if (!recipients || recipients.length === 0) return res.status(200).json({ sent: 0, reason: 'no recipients' });

    const inventoryUrl = APP_URL + '/dashboard?tab=inventory';
    let totalSent = 0;

    const { data: prefRows } = await sb.from('notification_preferences').select('*').in('user_id', recipients.map(r => r.id));
    const prefsBy = {}; (prefRows || []).forEach(p => { prefsBy[p.user_id] = p; });
    const since24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

    for (const product of lowProducts) {
      // De-dupe per product for 24h (ref_id, migration 013). The old check
      // matched on body text, so "Prizm" suppressed "Prizm Hobby" and one
      // unread alert blocked that product forever.
      let existing = null;
      if (product.id) {
        const r = await sb.from('notifications').select('id').eq('organization_id', org_id).eq('type', 'inventory_low')
          .eq('ref_id', String(product.id)).gte('created_at', since24h).limit(1).maybeSingle();
        if (!r.error) existing = r.data;
        else if (isMissingSchema(r.error)) {
          const r2 = await sb.from('notifications').select('id').eq('organization_id', org_id).eq('type', 'inventory_low')
            .gte('created_at', since24h).ilike('body', `${product.name} is down to%`).limit(1).maybeSingle();
          existing = r2.data;
        }
      }
      if (existing) continue;

      const title = 'Inventory running low';
      const body  = `${product.name} is down to ${product.current_stock} ${product.current_stock === 1 ? 'box' : 'boxes'}. You may want to restock before your next stream.`;

      const inserts = [];
      for (const recipient of recipients) {
        const prefs = prefsBy[recipient.id];
        const inApp = prefs ? prefs.in_app_notifications_enabled : true;
        const email = prefs ? prefs.email_notifications_enabled  : true;
        const inv   = prefs ? prefs.notify_inventory_low         : true;
        if (!inv) continue;
        if (inApp) inserts.push({ organization_id: org_id, user_id: recipient.id, type: 'inventory_low', title, body, action_url: inventoryUrl, ref_id: product.id ? String(product.id) : null });
        if (email) {
          const { data: authUser } = await sb.auth.admin.getUserById(recipient.id);
          const toEmail = authUser?.user?.email;
          if (toEmail) {
            const firstName = (recipient.display_name || '').split(' ')[0] || 'there';
            try {
              await sendEmail({ to: toEmail, subject: `Low inventory: ${product.name}`, html: buildInventoryLowHtml(firstName, product.name, product.current_stock, inventoryUrl), text: buildInventoryLowText(firstName, product.name, product.current_stock, inventoryUrl) });
            } catch (e) { console.error('Email error (inventory low):', e.message); }
          }
        }
        totalSent++;
      }
      const ins = await insertNotifications(sb, inserts);
      if (ins.error) console.error('inventory-low notifications insert failed:', ins.error.message);
    }
    return res.status(200).json({ sent: totalSent });
  }

  return fail(res, 400, 'Unknown notify action: ' + action);
}

// ═════════════════════════════════════════════════════════════════════════════
// AUTOMATED DB PROCESSES (Task 8)
// Called explicitly from route handlers — no triggers, logic stays visible
// ═════════════════════════════════════════════════════════════════════════════

// Called after stream closes — updates leaderboard_snapshots for all involved breakers
// Returns array of staff_ids that had updates (for milestone check)
async function updateLeaderboardOnStreamClose(sb, streamId, orgId) {
  // The snapshot month is the STREAM's month (break_date), not the server's
  // UTC month at close time — a Friday-night stream closed at 1am UTC on the
  // 1st belongs to Friday's month, and last month's board must still update.
  const { data: stream } = await sb.from('streams').select('break_date').eq('id', streamId).maybeSingle();
  const bd = (stream && stream.break_date) ? stream.break_date : new Date().toISOString().slice(0, 10);
  const year  = parseInt(bd.slice(0, 4), 10);
  const month = parseInt(bd.slice(5, 7), 10);
  const { start: monthStart, end: monthEnd } = monthRange(year, month);

  // Get all breaks for this stream
  const { data: streamBreaks } = await sb.from('breaks')
    .select('breaker_id').eq('stream_id', streamId);
  if (!streamBreaks || streamBreaks.length === 0) return [];

  const staffIds = [...new Set(streamBreaks.map(b => b.breaker_id).filter(Boolean))];
  if (staffIds.length === 0) return [];

  // One paged query for everyone involved this month, aggregated in memory
  const monthBreaks = await pageAll(() => sb.from('breaks').select('breaker_id, revenue')
    .eq('org_id', orgId).in('breaker_id', staffIds).gte('break_date', monthStart).lte('break_date', monthEnd));
  const agg = {};
  for (const b of monthBreaks) { const a = agg[b.breaker_id] = agg[b.breaker_id] || { count: 0, revenue: 0 }; a.count++; a.revenue += parseFloat(b.revenue) || 0; }

  const rows = [];
  for (const staffId of staffIds) {
    const a = agg[staffId] || { count: 0, revenue: 0 };
    rows.push({ org_id: orgId, staff_id: staffId, period_year: year, period_month: month, category: 'breaks_completed',  value: a.count });
    rows.push({ org_id: orgId, staff_id: staffId, period_year: year, period_month: month, category: 'revenue_generated', value: a.revenue });
  }
  await sb.from('leaderboard_snapshots').upsert(rows, { onConflict: 'org_id,staff_id,period_year,period_month,category' });

  // Ranks: one UPDATE with a window function (migration 013); falls back to the old loop
  for (const category of ['breaks_completed', 'revenue_generated']) {
    const r = await sb.rpc('recalc_leaderboard_ranks', { p_org: orgId, p_year: year, p_month: month, p_category: category });
    if (!r.error) continue;
    if (!isMissingSchema(r.error)) { console.error('recalc_leaderboard_ranks:', r.error.message); }
    const { data: ranked } = await sb.from('leaderboard_snapshots')
      .select('id, value').eq('org_id', orgId).eq('period_year', year)
      .eq('period_month', month).eq('category', category)
      .order('value', { ascending: false });
    for (let i = 0; i < (ranked || []).length; i++) {
      await sb.from('leaderboard_snapshots').update({ rank: i + 1 }).eq('id', ranked[i].id);
    }
  }

  return staffIds;
}

// Longest run of consecutive calendar days with at least one break.
function longestStreak(dates) {
  const days = [...new Set((dates || []).filter(Boolean).map(d => String(d).slice(0, 10)))].sort();
  let longest = 0, cur = 0, prev = null;
  for (const day of days) {
    cur = prev && Math.round((new Date(day + 'T00:00:00Z') - new Date(prev + 'T00:00:00Z')) / 86400000) === 1 ? cur + 1 : 1;
    longest = Math.max(longest, cur);
    prev = day;
  }
  return longest;
}

// Called after leaderboard update — checks automatic milestone thresholds for each staff member
// Returns array of newly-awarded milestone ids
async function checkMilestoneTriggers(sb, staffIds, orgId) {
  const newlyAwarded = [];

  // Get all automatic milestone definitions for this org + system milestones
  const { data: milestones } = await sb.from('milestone_definitions')
    .select('*')
    .or(`org_id.is.null,org_id.eq.${orgId}`)
    .eq('trigger_type', 'automatic')
    .eq('is_active', true);
  if (!milestones || milestones.length === 0) return newlyAwarded;

  for (const staffId of staffIds) {
    // All-time stats for this staff member in this org. (The old select asked for
    // breaks.commission_amount, a column that doesn't exist — the query failed,
    // every stat read 0, and automatic awards at stream close never fired.)
    const allBreaks = await pageAll(() => sb.from('breaks').select('revenue, break_date').eq('breaker_id', staffId).eq('org_id', orgId));
    const breaks  = allBreaks.length;
    const revenue = allBreaks.reduce((s, b) => s + (parseFloat(b.revenue) || 0), 0);
    const streak  = longestStreak(allBreaks.map(b => b.break_date));

    const statsMap = {
      breaks_completed:  breaks,
      revenue_generated: revenue,
      commission_earned: null,   // no source column — never awardable, skipped below
      streak_days:       streak,
    };

    // Already earned milestones for this staff member
    const { data: earned } = await sb.from('staff_milestones')
      .select('milestone_id').eq('staff_id', staffId);
    const earnedSet = new Set((earned || []).map(e => e.milestone_id));

    for (const m of milestones) {
      if (earnedSet.has(m.id)) continue;
      if (!m.trigger_metric || m.trigger_value == null) continue;
      const stat = statsMap[m.trigger_metric];
      if (stat == null) continue;
      if (stat >= parseFloat(m.trigger_value)) {
        // Award it
        const { error: awardErr } = await sb.from('staff_milestones').insert({
          staff_id: staffId, milestone_id: m.id, org_id: orgId, awarded_by: null
        });
        if (!awardErr) {
          newlyAwarded.push({ staff_id: staffId, milestone_id: m.id, name: m.name, badge_icon: m.badge_icon });
          // In-app notification
          await sb.from('notifications').insert({
            organization_id: orgId, user_id: staffId,
            type: 'milestone_awarded',
            title: m.badge_icon + ' Milestone Unlocked: ' + m.name,
            body: 'You just unlocked a new milestone. Check your profile to see your badge.',
            action_url: APP_URL + '/break'
          }).catch(() => {});
        }
      }
    }
  }

  return newlyAwarded;
}

// Called after stream closes — updates current_value on all active monthly goals for this org
async function updateGoalProgress(sb, orgId) {
  const now = new Date();
  const year  = now.getFullYear();
  const month = now.getMonth() + 1;
  const monthStart = new Date(year, month - 1, 1).toISOString();
  const monthEnd   = new Date(year, month, 0, 23, 59, 59).toISOString();

  const { data: goals } = await sb.from('monthly_goals')
    .select('*').eq('org_id', orgId).eq('goal_year', year).eq('goal_month', month);
  if (!goals || goals.length === 0) return;

  for (const goal of goals) {
    let currentValue = 0;

    if (goal.goal_type === 'organization_revenue') {
      const { data: streams } = await sb.from('streams')
        .select('final_sales').eq('org_id', orgId).eq('status', 'closed')
        .gte('closed_at', monthStart).lte('closed_at', monthEnd);
      currentValue = (streams || []).reduce((s, st) => s + (parseFloat(st.final_sales) || 0), 0);
    }

    if (goal.goal_type === 'individual_breaks' && goal.staff_id) {
      const { count } = await sb.from('breaks')
        .select('id', { count: 'exact', head: true })
        .eq('breaker_id', goal.staff_id).eq('org_id', orgId)
        .gte('created_at', monthStart).lte('created_at', monthEnd);
      currentValue = count || 0;
    }

    if (goal.goal_type === 'individual_revenue' && goal.staff_id) {
      const { data: breakData } = await sb.from('breaks')
        .select('revenue').eq('breaker_id', goal.staff_id).eq('org_id', orgId)
        .gte('created_at', monthStart).lte('created_at', monthEnd);
      currentValue = (breakData || []).reduce((s, b) => s + (parseFloat(b.revenue) || 0), 0);
    }

    await sb.from('monthly_goals')
      .update({ current_value: currentValue, updated_at: new Date().toISOString() })
      .eq('id', goal.id);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// EMAIL TEMPLATES (absorbed from notify files)
// ═════════════════════════════════════════════════════════════════════════════

function escHtml(str) {
  return String(str || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function buildStreamClosedText(name, streamKey, breaks, sortUrl) {
  return `Hey ${name},\n\n${streamKey} just closed. ${breaks} ${breaks === 1 ? 'break needs' : 'breaks need'} sorting.\n\nOldest stream is always first in your queue:\n${sortUrl}\n\n— Card Break Pro`;
}

function buildStreamClosedHtml(name, streamKey, breaks, sortUrl) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:'Segoe UI',system-ui,sans-serif;"><div style="max-width:560px;margin:40px auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);"><div style="background:#0d0d14;padding:24px 28px;"><div style="font-size:1rem;font-weight:800;letter-spacing:2px;color:#e2e8f0;">CARD <span style="color:#4f6ef7;">BREAK</span> PRO</div></div><div style="padding:32px 28px;"><p style="margin:0 0 16px;font-size:1rem;color:#1e293b;">Hey ${escHtml(name)},</p><p style="margin:0 0 16px;font-size:0.97rem;color:#334155;line-height:1.65;"><strong>${escHtml(streamKey)}</strong> just closed. <strong>${breaks} ${breaks === 1 ? 'break needs' : 'breaks need'} sorting.</strong></p><p style="margin:0 0 24px;font-size:0.9rem;color:#64748b;">Oldest stream is always first in your queue.</p><a href="${sortUrl}" style="display:inline-block;background:#4f6ef7;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:700;font-size:0.9rem;">Go to Sort Queue →</a><p style="margin:28px 0 0;font-size:0.85rem;color:#94a3b8;">— Card Break Pro</p></div></div></body></html>`;
}

function buildInventoryLowText(name, productName, stock, inventoryUrl) {
  return `Hey ${name},\n\n${productName} is down to ${stock} ${stock === 1 ? 'box' : 'boxes'}.\n\nYou may want to restock before your next stream.\n\nView inventory: ${inventoryUrl}\n\n— Card Break Pro`;
}

function buildInventoryLowHtml(name, productName, stock, inventoryUrl) {
  const stockColor = stock === 0 ? '#ef4444' : '#f59e0b';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:'Segoe UI',system-ui,sans-serif;"><div style="max-width:560px;margin:40px auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);"><div style="background:#0d0d14;padding:24px 28px;"><div style="font-size:1rem;font-weight:800;letter-spacing:2px;color:#e2e8f0;">CARD <span style="color:#4f6ef7;">BREAK</span> PRO</div></div><div style="padding:32px 28px;"><p style="margin:0 0 16px;font-size:1rem;color:#1e293b;">Hey ${escHtml(name)},</p><div style="background:#fffbeb;border:1px solid #fbbf24;border-radius:10px;padding:16px 20px;margin-bottom:20px;"><div style="font-size:0.75rem;font-weight:700;color:#b45309;text-transform:uppercase;margin-bottom:6px;">Low Stock Alert</div><div style="font-size:1.1rem;font-weight:800;color:#1e293b;">${escHtml(productName)}</div><div style="margin-top:4px;font-size:0.95rem;color:${stockColor};font-weight:700;">${stock} ${stock === 1 ? 'box' : 'boxes'} remaining</div></div><p style="margin:0 0 24px;font-size:0.9rem;color:#334155;line-height:1.65;">You may want to restock before your next stream.</p><a href="${inventoryUrl}" style="display:inline-block;background:#4f6ef7;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:700;font-size:0.9rem;">View Inventory →</a><p style="margin:28px 0 0;font-size:0.85rem;color:#94a3b8;">— Card Break Pro</p></div></div></body></html>`;
}

// ═════════════════════════════════════════════════════════════════════════════
// ANALYTICS
// ═════════════════════════════════════════════════════════════════════════════

// ─── Public platform stats (landing-page proof strip) ────────────────────────
// Aggregated across every org, no auth, edge-cached for an hour. OFF unless
// PUBLIC_STATS_ENABLED=1 so nothing about volume is published by accident;
// the landing page hides the strip when it gets { enabled: false }.
async function statsHandler(req, res, sb, action) {
  if (req.method !== 'GET') return fail(res, 405, 'Method not allowed');
  res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
  if (process.env.PUBLIC_STATS_ENABLED !== '1') return res.status(200).json({ enabled: false });

  const count = async (table, mod) => {
    let q = sb.from(table).select('id', { count: 'exact', head: true });
    if (mod) q = mod(q);
    const { count: c, error } = await q;
    if (error) throw error;
    return c || 0;
  };
  const [streams, breaks, buyers, sales] = await Promise.all([
    count('streams', q => q.eq('status', 'closed')),
    count('breaks'),
    count('buyers'),
    pageAll(() => sb.from('streams').select('final_sales').eq('status', 'closed').order('id'))
      .then(rows => rows.reduce((s, r) => s + (Number(r.final_sales) || 0), 0))
  ]);
  return res.status(200).json({
    enabled: true,
    streams_closed: streams,
    breaks_tracked: breaks,
    buyers_tracked: buyers,
    sales_tracked: Math.round(sales),
    generated_at: new Date().toISOString()
  });
}

async function analyticsHandler(req, res, sb, action) {
  if (req.method !== 'GET') return fail(res, 405, 'Method not allowed');

  const { err, profile } = await authenticate(req, sb);
  if (err) return fail(res, err.status, err.msg);
  if (profile.role !== 'owner') return fail(res, 403, 'Owner only');

  const PERIOD_DAYS = { '7d': 7, '30d': 30, '90d': 90, 'all': null };
  const period = req.query.period || '30d';
  if (!Object.prototype.hasOwnProperty.call(PERIOD_DAYS, period)) return fail(res, 400, 'Invalid period. Use 7d, 30d, 90d, or all');
  const periodDays = PERIOD_DAYS[period];
  const orgId = profile.org_id;

  const now = new Date();
  const cutoff    = periodDays ? new Date(now.getTime() - periodDays * 86400000).toISOString() : null;
  const prevCutoff = periodDays ? new Date(now.getTime() - 2 * periodDays * 86400000).toISOString() : null;

  // Every list here is paged — the 'all' period and the buyers table silently
  // truncated at 1,000 rows before (AUDIT AB-1).
  const streamSel = 'id,closed_at,break_date,final_sales,total_submitted_revenue,net_profit,break_count,total_product_cost';
  const [streams, prevStreams, breaks, buyers, staffRes, productsRes] = await Promise.all([
    pageAll(() => cutoff
      ? sb.from('streams').select(streamSel).eq('org_id', orgId).eq('status','closed').gte('closed_at', cutoff).order('id')
      : sb.from('streams').select(streamSel).eq('org_id', orgId).eq('status','closed').order('id')),
    periodDays
      ? pageAll(() => sb.from('streams').select('final_sales,net_profit').eq('org_id', orgId).eq('status','closed').gte('closed_at', prevCutoff).lt('closed_at', cutoff).order('id'))
      : Promise.resolve([]),
    pageAll(() => cutoff
      ? sb.from('breaks').select('breaker_id,revenue,net_profit').eq('org_id', orgId).gte('created_at', cutoff).order('id')
      : sb.from('breaks').select('breaker_id,revenue,net_profit').eq('org_id', orgId).order('id')),
    pageAll(() => sb.from('buyers').select('id,total_spent,temperature,total_breaks_purchased,created_at,last_purchase_date').eq('organization_id', orgId).order('id')),
    sb.from('profiles').select('id,display_name').eq('org_id', orgId).in('role', ['breaker', 'breaker/manager']),
    sb.from('products').select('id,name,current_stock').eq('org_id', orgId).lte('current_stock', 3)
  ]);

  const staff      = staffRes.data || [];
  const lowProducts = productsRes.data || [];

  // ── Stream aggregates ─────────────────────────────────────────────────────
  const totalStreams   = streams.length;
  const totalRevenue   = streams.reduce(function(s,x){ return s + (parseFloat(x.final_sales)||0); }, 0);
  const totalGrossRev  = streams.reduce(function(s,x){ return s + (parseFloat(x.total_submitted_revenue)||parseFloat(x.final_sales)||0); }, 0);
  const totalProfit    = streams.reduce(function(s,x){ return s + (parseFloat(x.net_profit)||0); }, 0);
  const totalBoxCost   = streams.reduce(function(s,x){ return s + (parseFloat(x.total_product_cost)||0); }, 0);
  // Platform fee = what buyers paid minus what the platform paid out
  const totalFees      = streams.reduce(function(s,x){ return s + Math.max(0,(parseFloat(x.total_submitted_revenue)||0)-(parseFloat(x.final_sales)||0)); }, 0);
  const totalBreakCount = streams.reduce(function(s,x){ return s + (parseInt(x.break_count)||0); }, 0);
  const marginPct      = totalRevenue ? (totalProfit / totalRevenue) * 100 : 0;
  const boxCostPct     = totalRevenue ? (totalBoxCost / totalRevenue) * 100 : 0;
  const feePct         = totalGrossRev ? (totalFees / totalGrossRev) * 100 : 0;

  // Day of week
  const byDay = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].map(function(n){ return { day:n, count:0, revenue:0, profit:0, avg_revenue:0, avg_profit:0 }; });
  streams.forEach(function(s) {
    const idx = new Date(s.closed_at || s.break_date).getDay();
    byDay[idx].count++;
    byDay[idx].revenue += parseFloat(s.final_sales)||0;
    byDay[idx].profit  += parseFloat(s.net_profit)||0;
  });
  byDay.forEach(function(d){ d.avg_revenue = d.count ? d.revenue/d.count : 0; d.avg_profit = d.count ? d.profit/d.count : 0; });

  // Weekly trend
  const trendMap = {};
  streams.forEach(function(s) {
    const date = new Date(s.closed_at || s.break_date);
    const ws = new Date(date); ws.setDate(date.getDate() - date.getDay());
    const key = ws.toISOString().split('T')[0];
    if (!trendMap[key]) trendMap[key] = { period:key, revenue:0, profit:0, count:0 };
    trendMap[key].revenue += parseFloat(s.final_sales)||0;
    trendMap[key].profit  += parseFloat(s.net_profit)||0;
    trendMap[key].count++;
  });
  const trend = Object.values(trendMap).sort(function(a,b){ return a.period < b.period ? -1 : 1; });

  // ── Previous period comparison ────────────────────────────────────────────
  const prevRevenue = prevStreams.reduce(function(s,x){ return s + (parseFloat(x.final_sales)||0); }, 0);
  const prevProfit  = prevStreams.reduce(function(s,x){ return s + (parseFloat(x.net_profit)||0); }, 0);
  const revChangePct    = prevRevenue > 0 ? ((totalRevenue - prevRevenue) / prevRevenue) * 100 : null;
  const profitChangePct = prevProfit  > 0 ? ((totalProfit  - prevProfit)  / prevProfit)  * 100 : null;

  // ── Buyer stats ───────────────────────────────────────────────────────────
  const totalBuyers   = buyers.length;
  const now30  = new Date(now); now30.setDate(now.getDate() - 30);
  const now7   = new Date(now); now7.setDate(now.getDate() - 7);
  const newThisMonth  = buyers.filter(function(b){ return b.created_at && new Date(b.created_at) >= now30; }).length;
  const newThisWeek   = buyers.filter(function(b){ return b.created_at && new Date(b.created_at) >= now7; }).length;
  const returnBuyers  = buyers.filter(function(b){ return (b.total_breaks_purchased||0) > 1; }).length;
  const retentionRate = totalBuyers ? (returnBuyers / totalBuyers) * 100 : 0;
  const avgSpend      = totalBuyers ? buyers.reduce(function(s,b){ return s+(parseFloat(b.total_spent)||0); }, 0) / totalBuyers : 0;

  const sorted10 = buyers.slice().sort(function(a,b){ return (parseFloat(b.total_spent)||0)-(parseFloat(a.total_spent)||0); });
  const top10Count   = Math.max(1, Math.ceil(totalBuyers * 0.1));
  const top10Rev     = sorted10.slice(0,top10Count).reduce(function(s,b){ return s+(parseFloat(b.total_spent)||0); }, 0);
  const totalBuyerRev = buyers.reduce(function(s,b){ return s+(parseFloat(b.total_spent)||0); }, 0);
  const top10Pct     = totalBuyerRev ? (top10Rev / totalBuyerRev) * 100 : 0;

  const atRiskFrom = new Date(now); atRiskFrom.setDate(now.getDate() - 20);
  const atRiskTo   = new Date(now); atRiskTo.setDate(now.getDate() - 14);
  const atRisk = buyers.filter(function(b){
    if (!b.last_purchase_date) return false;
    const d = new Date(b.last_purchase_date);
    return d >= atRiskFrom && d <= atRiskTo;
  }).length;

  const hot  = buyers.filter(function(b){ return b.temperature === 'hot';  }).length;
  const warm = buyers.filter(function(b){ return b.temperature === 'warm'; }).length;
  const cold = buyers.filter(function(b){ return b.temperature === 'cold'; }).length;

  // ── Staff performance ─────────────────────────────────────────────────────
  const staffMap = {};
  staff.forEach(function(p){ staffMap[p.id] = { id:p.id, name:p.display_name, revenue:0, profit:0, breaks:0 }; });
  breaks.forEach(function(b){
    if (staffMap[b.breaker_id]) {
      staffMap[b.breaker_id].revenue += parseFloat(b.revenue)||0;
      staffMap[b.breaker_id].profit  += parseFloat(b.net_profit)||0;
      staffMap[b.breaker_id].breaks++;
    }
  });
  const staffStats = Object.values(staffMap)
    .filter(function(s){ return s.breaks > 0; })
    .sort(function(a,b){ return b.revenue - a.revenue; })
    .slice(0, 10);

  return res.status(200).json({
    period,
    streams: {
      total: totalStreams,
      total_revenue: totalRevenue,
      total_profit: totalProfit,
      avg_revenue: totalStreams ? totalRevenue / totalStreams : 0,
      avg_profit:  totalStreams ? totalProfit  / totalStreams : 0,
      avg_breaks:  totalStreams ? totalBreakCount / totalStreams : 0,
      margin_pct:  marginPct,
      box_cost_pct: boxCostPct,
      fee_pct:     feePct,
      by_day: byDay,
      trend: trend
    },
    financial: {
      total_revenue: totalRevenue,
      total_profit:  totalProfit,
      prev_revenue:  prevRevenue,
      prev_profit:   prevProfit,
      revenue_change_pct:    revChangePct,
      profit_change_pct:     profitChangePct,
      margin_pct:    marginPct,
      box_cost_pct:  boxCostPct,
      fee_pct:       feePct
    },
    buyers: {
      total:          totalBuyers,
      new_this_month: newThisMonth,
      new_this_week:  newThisWeek,
      retention_rate: retentionRate,
      avg_spend:      avgSpend,
      top10_pct:      top10Pct,
      at_risk:        atRisk,
      hot, warm, cold
    },
    staff: staffStats,
    inventory: {
      low_stock_count: lowProducts.length,
      low_stock_items: lowProducts.map(function(p){ return { name: p.name, stock: p.current_stock }; })
    }
  });
}

// =============================================================================
// STREAM — DELETE
// =============================================================================
async function streamHandler(req, res, sb, action) {
  // Org-wide stream -> channel_id map. Breakers can only read their OWN streams
  // under RLS, so they can't build the buyer→account mapping client-side. This
  // returns every stream's channel for the caller's org via the service role,
  // so account filtering works the same for breakers as it does for owners.
  if (action === 'channelmap' && req.method === 'GET') {
    const { err, profile } = await authenticate(req, sb);
    if (err) return fail(res, err.status, err.msg);
    const out = {};
    let from = 0; const size = 1000;
    while (true) {
      const { data, error } = await sb.from('streams')
        .select('id, channel_id').eq('org_id', profile.org_id).range(from, from + size - 1);
      if (error) throw error;
      (data || []).forEach(function (s) { if (s.channel_id) out[s.id] = s.channel_id; });
      if (!data || data.length < size) break;
      from += size;
    }
    return res.status(200).json({ streamChannels: out });
  }

  if (action === 'delete' && req.method === 'DELETE') {
    const { err, profile } = await authenticate(req, sb);
    if (err) return fail(res, err.status, err.msg);
    if (!['owner', 'manager'].includes(profile.role)) return fail(res, 403, 'Owner or manager only');

    const streamId = req.query.streamId;
    if (!streamId || !/^[0-9a-f-]{36}$/.test(streamId)) return fail(res, 400, 'Invalid streamId');

    // Verify stream belongs to this org
    const { data: stream } = await sb.from('streams')
      .select('id, stream_key').eq('id', streamId).eq('org_id', profile.org_id).maybeSingle();
    if (!stream) return fail(res, 404, 'Stream not found');

    try {
      // 1. Restore product stock from breaks
      const { data: streamBreaks } = await sb.from('breaks')
        .select('products_used').eq('stream_id', streamId).eq('org_id', profile.org_id);
      const stockDeltas = {};
      (streamBreaks || []).forEach(function(b) {
        (b.products_used || []).forEach(function(p) {
          if (p.product_id) stockDeltas[p.product_id] = (stockDeltas[p.product_id] || 0) + (p.qty || 0);
        });
      });
      const logEntries = [];
      for (const [productId, qty] of Object.entries(stockDeltas)) {
        // Atomic restore (adjust_stock_admin, migration 013) — no read-then-write race
        const r = await sb.rpc('adjust_stock_admin', { p_org: profile.org_id, p_product_id: productId, p_delta: qty, p_action: 'restored', p_notes: 'Stream ' + stream.stream_key + ' deleted — stock restored' });
        if (!r.error) continue;
        if (!isMissingSchema(r.error)) { console.error('adjust_stock_admin failed:', r.error.message); }
        const { data: prod } = await sb.from('products')
          .select('current_stock, name, unit_cost').eq('id', productId).eq('org_id', profile.org_id).maybeSingle();
        if (prod) {
          await sb.from('products').update({ current_stock: (prod.current_stock || 0) + qty }).eq('id', productId);
          logEntries.push({ org_id: profile.org_id, product_id: productId, product_name: prod.name,
            action: 'restored', quantity: qty, unit_cost: prod.unit_cost,
            notes: 'Stream ' + stream.stream_key + ' deleted — stock restored' });
        }
      }
      if (logEntries.length) { const lg = await sb.from('inventory_log').insert(logEntries); if (lg.error) console.error('inventory_log restore failed:', lg.error.message); }

      // 2. Reverse buyer totals before deleting purchases
      const { data: purchases } = await sb.from('buyer_purchases')
        .select('buyer_id, amount').eq('stream_id', streamId).eq('organization_id', profile.org_id);
      if (purchases && purchases.length > 0) {
        const revMap = {}, cntMap = {};
        purchases.forEach(function(p) {
          revMap[p.buyer_id] = (revMap[p.buyer_id] || 0) + (parseFloat(p.amount) || 0);
          cntMap[p.buyer_id] = (cntMap[p.buyer_id] || 0) + 1;
        });
        for (const buyerId of Object.keys(revMap)) {
          const { data: b } = await sb.from('buyers')
            .select('total_spent, total_breaks_purchased, total_streams_participated')
            .eq('id', buyerId).maybeSingle();
          if (b) {
            const { error: revErr } = await sb.from('buyers').update({
              total_spent: Math.max(0, (parseFloat(b.total_spent) || 0) - revMap[buyerId]),
              total_breaks_purchased: Math.max(0, (b.total_breaks_purchased || 0) - cntMap[buyerId]),
              total_streams_participated: Math.max(0, (b.total_streams_participated || 1) - 1),
              updated_at: new Date().toISOString()
            }).eq('id', buyerId);
            if (revErr) throw new Error('buyer total reversal failed: ' + revErr.message);
          }
        }
      }

      // 3. Delete all dependent records then the stream. Check every delete —
      // a swallowed failure leaves orphaned rows or a stream whose buyer totals
      // were already reversed, and the user was told it deleted cleanly.
      // Tips are payroll money owed to the breaker — keep them, just detach from
      // the stream (tips_stream_id_fkey has no ON DELETE rule and blocked deletes).
      const delSteps = [
        ['tips',            sb.from('tips').update({ stream_id: null }).eq('stream_id', streamId).eq('org_id', profile.org_id)],
        ['buyer_purchases', sb.from('buyer_purchases').delete().eq('stream_id', streamId).eq('organization_id', profile.org_id)],
        ['sorter_splits',   sb.from('sorter_splits').delete().eq('stream_id', streamId)],
        ['stream_slip_imports', sb.from('stream_slip_imports').delete().eq('stream_id', streamId)],
        ['breaks',          sb.from('breaks').delete().eq('stream_id', streamId).eq('org_id', profile.org_id)],
        ['sort_tasks',      sb.from('sort_tasks').delete().eq('stream_id', streamId).eq('org_id', profile.org_id)],
        ['streams',         sb.from('streams').delete().eq('id', streamId).eq('org_id', profile.org_id)]
      ];
      for (const [name, q] of delSteps) {
        const { error: dErr } = await q;
        if (dErr) throw new Error('delete ' + name + ' failed: ' + dErr.message);
      }

      return res.status(200).json({ ok: true });
    } catch (e) {
      console.error('stream delete error:', e);
      return fail(res, 500, e.message);
    }
  }
  // Remove a sort task from the queue (stream + breaks are kept). Done server-side:
  // the client delete was RLS-gated to is_owner() and silently matched 0 rows for
  // managers, and the page never checked the result, so the trash button did nothing.
  if (action === 'delete-sort-task' && req.method === 'DELETE') {
    const { err, profile } = await authenticate(req, sb);
    if (err) return fail(res, err.status, err.msg);
    if (!['owner', 'manager'].includes(profile.role)) return fail(res, 403, 'Owner or manager only');

    const taskId = req.query.taskId;
    if (!taskId || !/^[0-9a-f-]{36}$/.test(taskId)) return fail(res, 400, 'Invalid taskId');

    const { data, error } = await sb.from('sort_tasks').delete()
      .eq('id', taskId).eq('org_id', profile.org_id).select('id');
    if (error) return fail(res, 500, error.message);
    if (!data || !data.length) return fail(res, 404, 'Sort task not found');
    return res.status(200).json({ ok: true });
  }
  return fail(res, 400, 'Unknown stream action: ' + action);
}

// =============================================================================
// TEAM — REMOVE MEMBER (soft-remove: revoke access, preserve history)
// =============================================================================
// A profile can't be hard-deleted once it has run streams/breaks — streams.breaker_id
// and breaks.breaker_id are NOT NULL FKs with no ON DELETE rule, and profiles.id
// cascades from auth.users, so deleting the auth user bounces the same FK error.
// Instead we orphan the profile from the org (org_id = NULL) and ban the auth user.
// Their historical streams/breaks/sales stay intact for reports and leaderboards.
async function teamHandler(req, res, sb, action) {
  // ── Deactivate a team member (soft delete — migrations/016) ──────────────
  // Never hard-deletes the row and never touches org_id or any foreign key:
  // the profile stays exactly where it is so every stream, break, payroll
  // run and sort task that references it keeps resolving a real name. Three
  // things happen instead: (1) deleted_at is stamped, which is what every
  // "active team" list and assignment dropdown filters on, and what
  // get_my_org_id() now checks so org-scoped RLS/RPC access dies immediately
  // even if their current token hasn't expired yet; (2) the auth user is
  // banned for ~100 years, blocking any future sign-in or token refresh;
  // (3) best-effort client-side kick via CBP.enforceActive happens on their
  // next page load/poll — see owner.html/manager.html/breaker.html/
  // sorter.html/exports.html/billing.html initAuth.
  if (action === 'deactivate' && req.method === 'POST') {
    const { err, profile } = await authenticate(req, sb);
    if (err) return fail(res, err.status, err.msg);
    if (profile.role !== 'owner') return fail(res, 403, 'Owner only');

    const memberId = (req.body && req.body.memberId) || req.query.memberId;
    if (!memberId || !/^[0-9a-f-]{36}$/.test(memberId)) return fail(res, 400, 'Invalid memberId');
    if (memberId === profile.id) return fail(res, 400, 'You cannot deactivate yourself');

    // Verify target is in this owner's org and is not the owner
    const { data: target } = await sb.from('profiles')
      .select('id, role, org_id, display_name, deleted_at').eq('id', memberId).maybeSingle();
    if (!target || target.org_id !== profile.org_id) return fail(res, 404, 'Member not found');
    if (target.role === 'owner') return fail(res, 400, 'Cannot deactivate an owner');
    if (target.deleted_at) return res.status(200).json({ ok: true, already: true });

    try {
      const { error: updErr } = await sb.from('profiles')
        .update({ deleted_at: new Date().toISOString() }).eq('id', memberId);
      if (updErr) throw updErr;

      // Best-effort: block future sign-ins/refreshes. Non-fatal — the
      // deleted_at flag above is what actually governs access (see
      // get_my_org_id() in migrations/016), so a ban failure here doesn't
      // leave the account usable, it just leaves the auth.users row un-banned
      // alongside an already-deactivated profile.
      await sb.auth.admin.updateUserById(memberId, { ban_duration: '876000h' })
        .then(null, function (e) { console.error('ban user failed (non-fatal):', e && e.message); });

      return res.status(200).json({ ok: true });
    } catch (e) {
      console.error('team deactivate error:', e);
      return fail(res, 500, e.message);
    }
  }

  // ── Restore a previously-deactivated team member ──────────────────────
  if (action === 'restore' && req.method === 'POST') {
    const { err, profile } = await authenticate(req, sb);
    if (err) return fail(res, err.status, err.msg);
    if (profile.role !== 'owner') return fail(res, 403, 'Owner only');

    const memberId = (req.body && req.body.memberId) || req.query.memberId;
    if (!memberId || !/^[0-9a-f-]{36}$/.test(memberId)) return fail(res, 400, 'Invalid memberId');

    const { data: target } = await sb.from('profiles')
      .select('id, org_id, deleted_at').eq('id', memberId).maybeSingle();
    if (!target || target.org_id !== profile.org_id) return fail(res, 404, 'Member not found');
    if (!target.deleted_at) return res.status(200).json({ ok: true, already: true });

    try {
      const { error: updErr } = await sb.from('profiles')
        .update({ deleted_at: null }).eq('id', memberId);
      if (updErr) throw updErr;

      await sb.auth.admin.updateUserById(memberId, { ban_duration: 'none' })
        .then(null, function (e) { console.error('unban user failed (non-fatal):', e && e.message); });

      return res.status(200).json({ ok: true });
    } catch (e) {
      console.error('team restore error:', e);
      return fail(res, 500, e.message);
    }
  }

  return fail(res, 400, 'Unknown team action: ' + action);
}
