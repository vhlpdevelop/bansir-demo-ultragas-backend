CREATE TABLE bansir.assistant_settings (
 tenant_id uuid PRIMARY KEY REFERENCES bansir.tenants(id), daily_limit integer NOT NULL CHECK(daily_limit BETWEEN 0 AND 2000)
);
CREATE TABLE bansir.assistant_calls (
 job_id uuid PRIMARY KEY REFERENCES bansir.jobs(id) ON DELETE CASCADE, tenant_id uuid NOT NULL, establishment_id uuid NOT NULL,
 phone text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), reserved boolean NOT NULL, result jsonb,
 error_code text, input_tokens integer NOT NULL DEFAULT 0, output_tokens integer NOT NULL DEFAULT 0
);
CREATE INDEX assistant_budget ON bansir.assistant_calls(tenant_id,created_at) WHERE reserved;
ALTER TABLE bansir.assistant_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE bansir.assistant_calls FORCE ROW LEVEL SECURITY;
CREATE POLICY assistant_worker ON bansir.assistant_calls TO bansir_worker USING(tenant_id=bansir.tenant_id() AND establishment_id=bansir.establishment_id());
GRANT SELECT,INSERT,UPDATE ON bansir.assistant_calls TO bansir_worker;
CREATE FUNCTION bansir.assistant_limit() RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
 SELECT coalesce((SELECT daily_limit FROM bansir.assistant_settings WHERE tenant_id=bansir.tenant_id()),0)
$$;
CREATE FUNCTION bansir.reserve_assistant(j uuid,p text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE t uuid:=bansir.tenant_id(); e uuid:=bansir.establishment_id(); allowed boolean;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('assistant-budget:'||t::text,0));
 SELECT count(*) FILTER(WHERE created_at>=date_trunc('day',now(),'UTC'))<bansir.assistant_limit() AND count(*) FILTER(WHERE phone=p AND created_at>now()-interval '1 hour')<10 INTO allowed
 FROM bansir.assistant_calls WHERE tenant_id=t AND reserved AND created_at>=least(date_trunc('day',now(),'UTC'),now()-interval '1 hour');
 INSERT INTO bansir.assistant_calls(job_id,tenant_id,establishment_id,phone,reserved,error_code)
 VALUES(j,t,e,p,allowed,CASE WHEN NOT allowed THEN 'AI_LIMIT' END) ON CONFLICT DO NOTHING;
 RETURN FOUND AND allowed;
END $$;
REVOKE ALL ON FUNCTION bansir.assistant_limit(),bansir.reserve_assistant(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.assistant_limit(),bansir.reserve_assistant(uuid,text) TO bansir_worker;

-- Invoked only after the signed event has been ingested and routed to its establishment.
CREATE FUNCTION bansir.queue_assistant(pid text,waba text,mid text,media text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE a record; m record; g record; cmd text;
BEGIN
 SELECT ma.* INTO a FROM bansir.meta_accounts ma JOIN bansir.assistant_settings st ON st.tenant_id=ma.tenant_id AND st.daily_limit>0
 WHERE ma.enabled AND ma.phone_number_id=pid AND ma.waba_id=waba;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT * INTO m FROM bansir.meta_messages WHERE (tenant_id,establishment_id,message_id)=(a.tenant_id,a.establishment_id,mid)
 AND direction='in' AND received_at BETWEEN now()-interval '10 minutes' AND now()+interval '5 minutes';
 IF NOT FOUND THEN RETURN; END IF;
 cmd:=lower(trim(regexp_replace(m.body,'[!?.]+$','','g')));
 IF media IS NULL AND (cmd IN ('','oi','olá','ola','bom dia','boa tarde','boa noite','sim','meu pedido') OR cmd ~ '^confirmar [a-f0-9]{8}$') THEN RETURN; END IF;
 IF media IS NOT NULL AND media !~ '^[0-9]{5,30}$' THEN RETURN; END IF;
 SELECT * INTO g FROM bansir.meta_greetings WHERE (tenant_id,establishment_id)=(a.tenant_id,a.establishment_id) AND enabled;
 IF NOT FOUND OR (g.recipient_filter IS NOT NULL AND g.recipient_filter<>m.phone) OR NOT bansir.meta_sender_active(a.tenant_id,a.establishment_id,g.sender_user_id,'settings') THEN RETURN; END IF;
 IF EXISTS(SELECT FROM bansir.meta_contacts WHERE (tenant_id,establishment_id,phone)=(a.tenant_id,a.establishment_id,m.phone) AND NOT opt_in)
 OR NOT EXISTS(SELECT FROM bansir.order_bot_store(a.tenant_id,a.establishment_id,m.received_at)) THEN RETURN; END IF;
 INSERT INTO bansir.jobs(tenant_id,establishment_id,kind,dedupe_key,payload,max_attempts)
 VALUES(a.tenant_id,a.establishment_id,'whatsapp','assistant:'||mid,jsonb_build_object('action','assistant','phone',m.phone,'mid',mid,
 'media',media,'permission','settings','userId',g.sender_user_id,'metaPhoneId',pid,'metaWabaId',waba),3) ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION bansir.queue_assistant(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.queue_assistant(text,text,text,text) TO bansir_worker,bansir_runtime;

ALTER TABLE bansir.storefront_orders ADD COLUMN customer_cancel_requested_at timestamptz;
CREATE FUNCTION bansir.assistant_pending_orders(p text) RETURNS TABLE(code text,total bigint,status text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
 SELECT upper(left(id::text,8)),total_cents,o.status FROM bansir.storefront_orders o WHERE tenant_id=bansir.tenant_id() AND establishment_id=bansir.establishment_id()
 AND phone=p AND (o.status='new' OR (o.status='accepted' AND created_at>now()-interval '2 days')) ORDER BY created_at DESC LIMIT 5
$$;
CREATE FUNCTION bansir.assistant_cancel(p text,code text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE t uuid:=bansir.tenant_id(); e uuid:=bansir.establishment_id(); ids uuid[];
BEGIN
 SELECT array_agg(id) INTO ids FROM bansir.storefront_orders WHERE tenant_id=t AND establishment_id=e AND phone=p AND (status='new' OR (status='accepted' AND created_at>now()-interval '2 days')) AND left(id::text,8)=lower(code);
 IF coalesce(cardinality(ids),0)<>1 THEN RETURN 'missing'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('accept:'||t::text||':'||e::text||':'||ids[1]::text,0));
 UPDATE bansir.storefront_orders SET status='cancelled',updated_at=now(),rejection_reason='Cancelado pelo cliente no WhatsApp'
 WHERE (tenant_id,establishment_id,id)=(t,e,ids[1]) AND phone=p AND status='new' AND sale_id IS NULL;
 IF FOUND THEN RETURN 'cancelled'; END IF;
 UPDATE bansir.storefront_orders SET customer_cancel_requested_at=coalesce(customer_cancel_requested_at,now()),updated_at=now()
 WHERE (tenant_id,establishment_id,id)=(t,e,ids[1]) AND phone=p AND status='accepted' AND sale_id IS NOT NULL;
 RETURN CASE WHEN FOUND THEN 'requested' ELSE 'missing' END;
END $$;
REVOKE ALL ON FUNCTION bansir.assistant_pending_orders(text),bansir.assistant_cancel(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.assistant_pending_orders(text),bansir.assistant_cancel(text,text) TO bansir_worker;
