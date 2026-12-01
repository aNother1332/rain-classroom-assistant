CREATE FUNCTION public.bb_due(p_now bigint) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
  SELECT jsonb_build_object('due',EXISTS(
    SELECT 1 FROM public.bb_schedule WHERE due<=p_now AND lease_until<p_now
  ));
$$;
REVOKE ALL ON FUNCTION public.bb_due(bigint) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.bb_due(bigint) TO service_role;
