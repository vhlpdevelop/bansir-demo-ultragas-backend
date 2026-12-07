-- The original intake skips closed-store events before creating a job.
-- Record that decision for the existing WhatsApp activity screen.
ALTER FUNCTION bansir.queue_assistant(text,text,text,text) RENAME TO queue_assistant_open;
REVOKE ALL ON FUNCTION bansir.queue_assistant_open(text,text,text,text) FROM PUBLIC,bansir_worker,bansir_runtime;
CREATE FUNCTION bansir.queue_assistant(pid text,waba text,mid text,media text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE msg record; reason text;
BEGIN
 SELECT m.tenant_id,m.establishment_id,m.received_at,s.config,g.bot_excluded_phones,m.phone
 INTO msg FROM bansir.meta_accounts a JOIN bansir.meta_messages m USING(tenant_id,establishment_id)
 JOIN bansir.meta_greetings g USING(tenant_id,establishment_id)
 JOIN bansir.storefronts s USING(tenant_id,establishment_id)
 WHERE a.enabled AND g.enabled AND a.phone_number_id=pid AND a.waba_id=waba AND m.message_id=mid AND m.direction='in'
 AND m.received_at BETWEEN now()-interval '10 minutes' AND now()+interval '5 minutes';
 IF FOUND THEN
  IF NOT coalesce((msg.config->>'acceptingOrders')::boolean,true) OR msg.config#>>'{businessHours,enabled}' IS DISTINCT FROM 'true'
     OR NOT bansir.whatsapp_open_at(jsonb_set(msg.config,'{businessHours,ignoreWhatsappOutsideHours}','true'),msg.received_at)
     OR NOT bansir.whatsapp_open_at(jsonb_set(msg.config,'{businessHours,ignoreWhatsappOutsideHours}','true'),now()) THEN
   reason:='META_OUTSIDE_BUSINESS_HOURS';
  ELSIF NOT EXISTS(SELECT FROM bansir.cash_sessions WHERE (tenant_id,establishment_id)=(msg.tenant_id,msg.establishment_id)
     AND closed_at IS NULL AND opened_at<=msg.received_at) THEN reason:='META_CASH_CLOSED';
  END IF;
  IF reason IS NOT NULL THEN
   IF msg.phone=ANY(msg.bot_excluded_phones) THEN reason:='META_MANUAL_CONTACT'; END IF;
   INSERT INTO bansir.jobs(tenant_id,establishment_id,kind,dedupe_key,payload,state,completed_at,last_error)
   VALUES(msg.tenant_id,msg.establishment_id,'whatsapp','gate:'||mid,jsonb_build_object('action','gate'),'done',now(),reason)
   ON CONFLICT(tenant_id,establishment_id,kind,dedupe_key) DO NOTHING;
   RETURN;
  END IF;
 END IF;
 PERFORM bansir.queue_assistant_open(pid,waba,mid,media);
END $$;
REVOKE ALL ON FUNCTION bansir.queue_assistant(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.queue_assistant(text,text,text,text) TO bansir_worker,bansir_runtime;
