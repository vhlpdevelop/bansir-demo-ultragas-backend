ALTER TABLE bansir.assistant_calls ADD COLUMN redirected_at timestamptz;
CREATE FUNCTION bansir.assistant_redirect_once(p text,j uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE t uuid:=bansir.tenant_id(); e uuid:=bansir.establishment_id();
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('redirect:'||t::text||e::text||p,0));
 IF EXISTS(SELECT FROM bansir.assistant_calls WHERE tenant_id=t AND establishment_id=e AND phone=p AND job_id<>j AND redirected_at>now()-interval '30 minutes') THEN RETURN false; END IF;
 UPDATE bansir.assistant_calls SET redirected_at=coalesce(redirected_at,now()) WHERE job_id=j AND tenant_id=t AND establishment_id=e AND phone=p;
 RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION bansir.assistant_redirect_once(text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.assistant_redirect_once(text,uuid) TO bansir_worker;
