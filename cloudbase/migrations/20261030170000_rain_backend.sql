-- New server-only namespace. No existing application tables are modified.
-- Rollback after explicit data-loss approval: drop function public.rain_store;
-- then drop rain_ai_jobs, rain_sessions, rain_vault. Never run automatically.
CREATE TABLE public.rain_vault (
  uid text NOT NULL, name text NOT NULL, value text NOT NULL,
  PRIMARY KEY (uid, name)
);
CREATE TABLE public.rain_sessions (
  id text PRIMARY KEY, uid text NOT NULL, expires bigint NOT NULL
);
CREATE INDEX rain_sessions_expiry ON public.rain_sessions(expires);
CREATE TABLE public.rain_ai_jobs (
  uid text NOT NULL, request_id text NOT NULL, day text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','done','failed')),
  result text, updated bigint NOT NULL,
  PRIMARY KEY (uid, request_id)
);
CREATE INDEX rain_ai_daily ON public.rain_ai_jobs(uid, day, status);
ALTER TABLE public.rain_vault ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rain_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rain_ai_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rain_vault, public.rain_sessions, public.rain_ai_jobs FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.rain_store(
  p_op text, p_uid text, p_name text, p_value text,
  p_day text, p_request_id text, p_limit integer, p_now bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE found_value text; found_uid text; prior public.rain_ai_jobs%ROWTYPE; n integer;
BEGIN
  IF p_op='health' THEN RETURN jsonb_build_object('ok',true); END IF;
  IF p_op='identify' THEN
    SELECT uid INTO found_uid FROM public.rain_sessions WHERE id=p_name AND expires>p_now;
    IF found_uid IS NULL THEN RETURN jsonb_build_object('error','AUTH_REQUIRED'); END IF;
    RETURN jsonb_build_object('uid',found_uid);
  ELSIF p_op='logout' THEN
    DELETE FROM public.rain_sessions WHERE id=p_name; RETURN '{}'::jsonb;
  END IF;
  IF p_uid='' THEN RAISE EXCEPTION 'uid required'; END IF;
  -- Serialize quota reservation per user across all container instances.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_uid,0));
  CASE p_op
    WHEN 'get' THEN
      SELECT value INTO found_value FROM public.rain_vault WHERE uid=p_uid AND name=p_name;
      RETURN jsonb_build_object('value',found_value);
    WHEN 'put' THEN
      INSERT INTO public.rain_vault VALUES(p_uid,p_name,p_value)
        ON CONFLICT(uid,name) DO UPDATE SET value=excluded.value;
    WHEN 'delete' THEN
      DELETE FROM public.rain_vault WHERE uid=p_uid AND name=p_name;
    WHEN 'delete_prefix' THEN
      DELETE FROM public.rain_vault WHERE uid=p_uid AND left(name,length(p_name))=p_name;
    WHEN 'session' THEN
      DELETE FROM public.rain_sessions WHERE expires<p_now;
      INSERT INTO public.rain_sessions VALUES(p_name,p_uid,p_now+604800000);
    WHEN 'used' THEN
      SELECT count(*) INTO n FROM public.rain_ai_jobs WHERE uid=p_uid AND day=p_day AND status IN ('pending','done');
      RETURN jsonb_build_object('used',n);
    WHEN 'reserve' THEN
      UPDATE public.rain_ai_jobs SET status='failed' WHERE uid=p_uid AND status='pending' AND updated<p_now-600000;
      SELECT * INTO prior FROM public.rain_ai_jobs WHERE uid=p_uid AND request_id=p_request_id;
      IF prior.status='done' THEN RETURN jsonb_build_object('cached',prior.result); END IF;
      IF prior.status='pending' THEN RETURN jsonb_build_object('error','IN_PROGRESS'); END IF;
      SELECT count(*) INTO n FROM public.rain_ai_jobs WHERE uid=p_uid AND day=p_day AND status IN ('pending','done');
      IF n>=least(p_limit,10) THEN RETURN jsonb_build_object('error','QUOTA_EXCEEDED'); END IF;
      INSERT INTO public.rain_ai_jobs VALUES(p_uid,p_request_id,p_day,'pending',NULL,p_now)
        ON CONFLICT(uid,request_id) DO UPDATE SET day=excluded.day,status='pending',result=NULL,updated=p_now;
    WHEN 'finish' THEN
      UPDATE public.rain_ai_jobs SET status='done',result=p_value,updated=p_now
        WHERE uid=p_uid AND request_id=p_request_id AND status='pending';
    WHEN 'refund' THEN
      UPDATE public.rain_ai_jobs SET status='failed',updated=p_now
        WHERE uid=p_uid AND request_id=p_request_id AND status='pending';
    ELSE RAISE EXCEPTION 'unsupported store operation';
  END CASE;
  RETURN '{}'::jsonb;
END;
$$;
REVOKE ALL ON FUNCTION public.rain_store(text,text,text,text,text,text,integer,bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rain_store(text,text,text,text,text,text,integer,bigint) TO service_role;
