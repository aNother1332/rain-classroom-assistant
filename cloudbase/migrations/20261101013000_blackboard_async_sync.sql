-- Foreground requests return immediately; durable schedule survives container restarts.
CREATE OR REPLACE FUNCTION public.bb_jobs(p_op text,p_uid text,p_id text,p_value text,p_kind text,p_now bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE selected_uid text; row_value public.bb_outbox%ROWTYPE; rows_value jsonb;
BEGIN
  IF p_op='status' THEN
    SELECT jsonb_build_object('running',lease_until>p_now,'queued',due<=p_now AND lease_until<=p_now) INTO rows_value FROM public.bb_schedule WHERE uid=p_uid;
    RETURN coalesce(rows_value,'{}'::jsonb);
  END IF;
  IF p_op='claim' THEN
    SELECT uid INTO selected_uid FROM public.bb_schedule
      WHERE due<=p_now AND lease_until<p_now AND (p_uid='' OR uid=p_uid)
      ORDER BY due FOR UPDATE SKIP LOCKED LIMIT 1;
    IF selected_uid IS NULL THEN RETURN '{}'::jsonb; END IF;
    UPDATE public.bb_schedule SET lease_until=p_now+360000,lease_id=p_id WHERE uid=selected_uid;
    RETURN jsonb_build_object('uid',selected_uid);
  END IF;
  IF p_uid='' THEN RAISE EXCEPTION 'uid required'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('bb:'||p_uid,0));
  CASE p_op
    WHEN 'enroll' THEN
      INSERT INTO public.bb_schedule(uid,due) VALUES(p_uid,p_now)
      ON CONFLICT(uid) DO UPDATE SET due=excluded.due;
    WHEN 'finish' THEN
      UPDATE public.bb_schedule SET due=p_now,lease_until=0,lease_id=''
      WHERE uid=p_uid AND lease_id=p_id;
    WHEN 'remove' THEN
      DELETE FROM public.bb_schedule WHERE uid=p_uid;
      DELETE FROM public.bb_outbox WHERE uid=p_uid;
    WHEN 'enqueue' THEN
      INSERT INTO public.bb_outbox(uid,id,payload,kind,created,updated)
      VALUES(p_uid,p_id,p_value,p_kind,p_now,p_now) ON CONFLICT(uid,id) DO NOTHING;
    WHEN 'mail_claim' THEN
      UPDATE public.bb_outbox SET state='unknown',updated=p_now
      WHERE uid=p_uid AND state='sending' AND updated<p_now-240000;
      SELECT * INTO row_value FROM public.bb_outbox WHERE uid=p_uid AND state='pending'
        ORDER BY created,id FOR UPDATE SKIP LOCKED LIMIT 1;
      IF row_value.id IS NULL THEN RETURN '{}'::jsonb; END IF;
      UPDATE public.bb_outbox SET state='sending',updated=p_now WHERE uid=p_uid AND id=row_value.id;
      RETURN jsonb_build_object('id',row_value.id,'payload',row_value.payload);
    WHEN 'mail_done' THEN
      UPDATE public.bb_outbox SET state=p_kind,updated=p_now WHERE uid=p_uid AND id=p_id AND state='sending';
    WHEN 'mail_cancel' THEN
      UPDATE public.bb_outbox SET state='failed',updated=p_now WHERE uid=p_uid AND state='pending';
    WHEN 'history' THEN
      SELECT jsonb_agg(jsonb_build_object('id',id,'kind',kind,'state',state,'created',created,'updated',updated))
      INTO rows_value FROM (SELECT * FROM public.bb_outbox WHERE uid=p_uid ORDER BY created DESC LIMIT 30) t;
      RETURN jsonb_build_object('messages',coalesce(rows_value,'[]'::jsonb));
    ELSE RAISE EXCEPTION 'unsupported operation';
  END CASE;
  RETURN '{}'::jsonb;
END; $$;
REVOKE ALL ON FUNCTION public.bb_jobs(text,text,text,text,text,bigint) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.bb_jobs(text,text,text,text,text,bigint) TO service_role;
