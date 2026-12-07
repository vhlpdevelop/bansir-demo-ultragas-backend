CREATE OR REPLACE FUNCTION bansir.queue_assistant_open(pid text,waba text,mid text,media text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE a record; m record; g record; previous record; mergeable boolean;
BEGIN
 SELECT ma.* INTO a FROM bansir.meta_accounts ma JOIN bansir.assistant_settings st ON st.tenant_id=ma.tenant_id AND st.daily_limit>0
 WHERE ma.enabled AND ma.phone_number_id=pid AND ma.waba_id=waba;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT * INTO m FROM bansir.meta_messages WHERE (tenant_id,establishment_id,message_id)=(a.tenant_id,a.establishment_id,mid)
 AND direction='in' AND received_at BETWEEN now()-interval '10 minutes' AND now()+interval '5 minutes';
 IF NOT FOUND THEN RETURN; END IF;
 IF media IS NULL AND coalesce(trim(m.body),'')='' THEN RETURN; END IF;
 IF media IS NOT NULL AND media !~ '^[0-9]{5,30}$' THEN RETURN; END IF;
 SELECT * INTO g FROM bansir.meta_greetings WHERE (tenant_id,establishment_id)=(a.tenant_id,a.establishment_id) AND enabled;
 IF NOT FOUND OR g.bot_paused OR (g.recipient_filter IS NOT NULL AND g.recipient_filter<>m.phone) OR m.phone=ANY(g.bot_excluded_phones) OR NOT bansir.meta_sender_active(a.tenant_id,a.establishment_id,g.sender_user_id,'settings') THEN RETURN; END IF;
 IF EXISTS(SELECT FROM bansir.meta_contacts WHERE (tenant_id,establishment_id,phone)=(a.tenant_id,a.establishment_id,m.phone) AND NOT opt_in)
 OR NOT EXISTS(SELECT FROM bansir.order_bot_store(a.tenant_id,a.establishment_id,m.received_at)) THEN RETURN; END IF;
 -- Coalesce only pending consecutive text messages; media and explicit commands keep their own jobs.
 PERFORM pg_advisory_xact_lock(hashtextextended('assistant-burst:'||a.tenant_id||a.establishment_id||m.phone,0));
 IF EXISTS(SELECT FROM bansir.jobs WHERE tenant_id=a.tenant_id AND establishment_id=a.establishment_id AND kind='whatsapp' AND dedupe_key='assistant:'||mid) THEN RETURN; END IF;
 mergeable:=media IS NULL AND m.body !~* '^\s*(\[|cancelar |confirmar )';
 IF mergeable THEN
  SELECT * INTO previous FROM bansir.jobs WHERE tenant_id=a.tenant_id AND establishment_id=a.establishment_id
   AND kind='whatsapp' AND payload->>'action'='assistant' AND payload->>'phone'=m.phone
   AND created_at>=clock_timestamp()-interval '6 seconds' ORDER BY created_at DESC,id DESC LIMIT 1 FOR UPDATE;
  IF FOUND AND previous.state='pending' AND previous.payload->>'mergeText'='true'
   AND previous.available_at>clock_timestamp() AND previous.attempts=0
   AND (previous.payload->>'eventTime')::timestamptz<=m.received_at THEN
   IF (previous.payload->'burstIds') ? mid THEN RETURN; END IF;
   INSERT INTO bansir.jobs(tenant_id,establishment_id,kind,dedupe_key,payload,state,completed_at)
   VALUES(a.tenant_id,a.establishment_id,'whatsapp','assistant:'||mid,jsonb_build_object('action','merged-text'),'done',now());
   UPDATE bansir.jobs SET payload=payload||jsonb_build_object('mid',mid,'eventTime',m.received_at,'burstIds',(payload->'burstIds')||jsonb_build_array(mid)),
    available_at=least(previous.created_at+interval '6 seconds',clock_timestamp()+interval '3 seconds') WHERE id=previous.id;
   RETURN;
  END IF;
 END IF;
 INSERT INTO bansir.jobs(tenant_id,establishment_id,kind,dedupe_key,payload,max_attempts,available_at)
 VALUES(a.tenant_id,a.establishment_id,'whatsapp','assistant:'||mid,jsonb_build_object('action','assistant','phone',m.phone,'mid',mid,
 'mergeText',mergeable,'eventTime',m.received_at,'burstIds',jsonb_build_array(mid),'media',media,'permission','settings','userId',g.sender_user_id,'metaPhoneId',pid,'metaWabaId',waba),3,
 CASE WHEN media IS NULL THEN now()+interval '3 seconds' ELSE now()+interval '1 second' END) ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION bansir.queue_assistant_open(text,text,text,text) FROM PUBLIC,bansir_worker,bansir_runtime;

