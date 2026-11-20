-- ============================================================
-- 022 — Break type (Team / Condensed / Character-Player), read from spots
-- Run in Supabase: SQL Editor → New Query → paste → Run.
-- Safe to re-run.
--
-- Sorters and owners need to know each break's size. Instead of a checkbox
-- the breaker could get wrong, the type comes from Spots Sold using the org's
-- ranges (default: 1–60 Team, 61–150 Condensed, 151+ Character/Player). A
-- break that ran with unsold spots can be overridden by the breaker; the
-- override is flagged (break_type_overridden) so the owner can see it.
--
-- One trigger labels every break however it's saved (breaker entry, owner
-- entry, Edit Stream), and keeps a per-stream tally on streams so sorters —
-- who read streams, not breaks — see "4 Team · 2 Condensed" in their queue.
-- Changing the ranges relabels that org's breaks (overrides are kept).
-- ============================================================

-- ── Columns ──────────────────────────────────────────────────────────────
ALTER TABLE public.organizations ADD COLUMN IF NOT EXISTS break_team_max      integer NOT NULL DEFAULT 60;
ALTER TABLE public.organizations ADD COLUMN IF NOT EXISTS break_condensed_max integer NOT NULL DEFAULT 150;
ALTER TABLE public.organizations DROP CONSTRAINT IF EXISTS organizations_break_ranges_check;
ALTER TABLE public.organizations ADD CONSTRAINT organizations_break_ranges_check
  CHECK (break_team_max >= 1 AND break_condensed_max > break_team_max);

ALTER TABLE public.breaks ADD COLUMN IF NOT EXISTS break_type            text;
ALTER TABLE public.breaks ADD COLUMN IF NOT EXISTS break_type_overridden boolean NOT NULL DEFAULT false;
ALTER TABLE public.breaks DROP CONSTRAINT IF EXISTS breaks_break_type_check;
ALTER TABLE public.breaks ADD CONSTRAINT breaks_break_type_check
  CHECK (break_type IS NULL OR break_type IN ('team', 'condensed', 'character'));

ALTER TABLE public.streams ADD COLUMN IF NOT EXISTS break_type_counts jsonb NOT NULL DEFAULT '{}'::jsonb;

-- ── Classifier ───────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cbp_classify_break(p_spots integer, p_team_max integer, p_condensed_max integer)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_spots IS NULL OR p_spots <= 0 THEN NULL
    WHEN p_spots <= p_team_max            THEN 'team'
    WHEN p_spots <= p_condensed_max       THEN 'condensed'
    ELSE 'character'
  END
$$;

-- ── Label each break as it's saved ───────────────────────────────────────
CREATE OR REPLACE FUNCTION public.cbp_breaks_set_type()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE t_max integer; c_max integer;
BEGIN
  -- An override with no type is meaningless — fall back to automatic
  IF NEW.break_type_overridden AND NEW.break_type IS NULL THEN NEW.break_type_overridden := false; END IF;
  IF NOT NEW.break_type_overridden THEN
    SELECT break_team_max, break_condensed_max INTO t_max, c_max FROM organizations WHERE id = NEW.org_id;
    NEW.break_type := cbp_classify_break(round(NEW.spots)::integer, coalesce(t_max, 60), coalesce(c_max, 150));
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS breaks_set_type ON public.breaks;
CREATE TRIGGER breaks_set_type BEFORE INSERT OR UPDATE OF spots, break_type, break_type_overridden, org_id
  ON public.breaks FOR EACH ROW EXECUTE FUNCTION public.cbp_breaks_set_type();

-- ── Per-stream tally for the sort queue ──────────────────────────────────
CREATE OR REPLACE FUNCTION public.cbp_recount_stream_types(p_stream uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE streams SET break_type_counts = coalesce((
    SELECT jsonb_object_agg(break_type, n) FROM (
      SELECT break_type, count(*) AS n FROM breaks
      WHERE stream_id = p_stream AND break_type IS NOT NULL GROUP BY break_type) x
  ), '{}'::jsonb)
  WHERE id = p_stream
$$;

CREATE OR REPLACE FUNCTION public.cbp_breaks_recount()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.stream_id IS NOT NULL THEN PERFORM cbp_recount_stream_types(OLD.stream_id); END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.stream_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.stream_id IS DISTINCT FROM OLD.stream_id) THEN
    PERFORM cbp_recount_stream_types(NEW.stream_id);
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS breaks_recount_types ON public.breaks;
CREATE TRIGGER breaks_recount_types AFTER INSERT OR DELETE OR UPDATE OF break_type, stream_id
  ON public.breaks FOR EACH ROW EXECUTE FUNCTION public.cbp_breaks_recount();

-- ── Owner changes the ranges → relabel that org's automatic breaks ───────
CREATE OR REPLACE FUNCTION public.cbp_org_relabel_breaks()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE breaks SET break_type = cbp_classify_break(round(spots)::integer, NEW.break_team_max, NEW.break_condensed_max)
  WHERE org_id = NEW.id AND NOT break_type_overridden
    AND break_type IS DISTINCT FROM cbp_classify_break(round(spots)::integer, NEW.break_team_max, NEW.break_condensed_max);
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS organizations_relabel_breaks ON public.organizations;
CREATE TRIGGER organizations_relabel_breaks AFTER UPDATE OF break_team_max, break_condensed_max
  ON public.organizations FOR EACH ROW
  WHEN (OLD.break_team_max IS DISTINCT FROM NEW.break_team_max OR OLD.break_condensed_max IS DISTINCT FROM NEW.break_condensed_max)
  EXECUTE FUNCTION public.cbp_org_relabel_breaks();

-- ── Backfill: label existing breaks from their saved spots ───────────────
-- Per-row recount is skipped here; the set-based tally below does it once.
ALTER TABLE public.breaks DISABLE TRIGGER breaks_recount_types;
UPDATE public.breaks b
SET break_type = public.cbp_classify_break(round(b.spots)::integer, o.break_team_max, o.break_condensed_max)
FROM public.organizations o
WHERE o.id = b.org_id AND NOT b.break_type_overridden
  AND b.break_type IS DISTINCT FROM public.cbp_classify_break(round(b.spots)::integer, o.break_team_max, o.break_condensed_max);
ALTER TABLE public.breaks ENABLE TRIGGER breaks_recount_types;

-- Set-based tally for every stream
UPDATE public.streams s SET break_type_counts = coalesce(x.counts, '{}'::jsonb)
FROM (
  SELECT st.id, (SELECT jsonb_object_agg(break_type, n) FROM (
    SELECT break_type, count(*) AS n FROM public.breaks
    WHERE stream_id = st.id AND break_type IS NOT NULL GROUP BY break_type) y) AS counts
  FROM public.streams st
) x
WHERE x.id = s.id AND s.break_type_counts IS DISTINCT FROM coalesce(x.counts, '{}'::jsonb);

-- ── Sanity ───────────────────────────────────────────────────────────────
SELECT coalesce(break_type, '(no spots entered)') AS break_type, count(*) AS breaks
FROM public.breaks GROUP BY 1 ORDER BY 2 DESC;
