CREATE TABLE bansir.service_signals (
 service text NOT NULL, code text NOT NULL, seen_at timestamptz NOT NULL DEFAULT now(), occurrences bigint NOT NULL DEFAULT 1,
 PRIMARY KEY(service,code)
);
CREATE FUNCTION bansir.service_signal(s text,c text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
BEGIN
 IF s NOT IN ('api','notification','fiscal','whatsapp','meta-cell','gemini') OR c !~ '^[A-Z0-9_]{2,64}$' THEN RETURN; END IF;
 INSERT INTO bansir.service_signals(service,code) VALUES(s,c) ON CONFLICT(service,code) DO UPDATE SET seen_at=now(),occurrences=bansir.service_signals.occurrences+1;
END $$;
REVOKE ALL ON FUNCTION bansir.service_signal(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.service_signal(text,text) TO bansir_runtime,bansir_worker;

CREATE FUNCTION bansir.platform_services(session_hash text, operation text, payload jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE profile jsonb; target uuid; limit_value integer;
BEGIN
 profile:=bansir.platform_command(session_hash,'me','{}');
 IF (profile->>'mustChangePassword')::boolean THEN RAISE EXCEPTION 'Troque a senha inicial.' USING ERRCODE='42501'; END IF;
 IF operation='assistant-settings' THEN
  target:=(payload->>'tenantId')::uuid; limit_value:=(payload->>'dailyLimit')::integer;
  INSERT INTO bansir.assistant_settings VALUES(target,limit_value) ON CONFLICT(tenant_id) DO UPDATE SET daily_limit=excluded.daily_limit;
  INSERT INTO bansir.platform_audit(admin_id,action,target_id) SELECT admin_id,'assistant_settings',target FROM bansir.platform_sessions WHERE token_hash=session_hash;
  RETURN jsonb_build_object('dailyLimit',limit_value);
 END IF;
 IF operation<>'services' THEN RAISE EXCEPTION 'Operação inválida' USING ERRCODE='22023'; END IF;
 RETURN jsonb_build_object('checkedAt',now(),
 'signals',(SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY seen_at DESC),'[]') FROM bansir.service_signals s),
 'queues',(SELECT coalesce(jsonb_agg(to_jsonb(q)),'[]') FROM (
   SELECT kind,count(*) FILTER(WHERE state='pending') pending,count(*) FILTER(WHERE state='running') running,
   count(*) FILTER(WHERE state='dead') dead,min(available_at) FILTER(WHERE state='pending') oldest FROM bansir.jobs GROUP BY kind) q),
 'failures',(SELECT coalesce(jsonb_agg(to_jsonb(j)),'[]') FROM (
  SELECT kind,tenant_id,last_error AS code,state,created_at AS queued_at,attempts FROM bansir.jobs WHERE last_error IS NOT NULL AND state IN ('dead','pending')
  ORDER BY created_at DESC LIMIT 30) j),
 'ai',(SELECT coalesce(jsonb_agg(to_jsonb(x)),'[]') FROM (
  SELECT t.id,t.name,coalesce(st.daily_limit,0) daily_limit,count(a.job_id) FILTER(WHERE a.reserved) calls,
  count(a.job_id) FILTER(WHERE a.error_code IS NOT NULL) failures,coalesce(sum(a.input_tokens),0) input_tokens,coalesce(sum(a.output_tokens),0) output_tokens
  FROM bansir.tenants t LEFT JOIN bansir.assistant_settings st ON st.tenant_id=t.id LEFT JOIN bansir.assistant_calls a ON a.tenant_id=t.id AND a.created_at>=date_trunc('day',now(),'UTC')
  GROUP BY t.id,t.name,st.daily_limit ORDER BY t.name) x),
 'aiErrors',(SELECT coalesce(jsonb_agg(to_jsonb(x)),'[]') FROM (SELECT tenant_id,error_code AS code,created_at FROM bansir.assistant_calls WHERE error_code IS NOT NULL ORDER BY created_at DESC LIMIT 20) x));
END $$;
REVOKE ALL ON FUNCTION bansir.platform_services(text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.platform_services(text,text,jsonb) TO bansir_runtime;
