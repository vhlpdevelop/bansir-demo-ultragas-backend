ALTER TABLE bansir.meta_greetings
 ADD COLUMN IF NOT EXISTS bot_paused boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION bansir.queue_meta_greeting() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE cfg record;account record;last_at timestamptz;command text;answer text;is_greeting boolean;is_confirm_word boolean;
BEGIN
 IF NEW.direction<>'in' OR NEW.status<>'received' OR NEW.received_at<now()-interval '10 minutes' OR NEW.received_at>now()+interval '5 minutes' THEN RETURN NEW; END IF;
 command:=regexp_replace(lower(trim(regexp_replace(NEW.body,'[!?,.;:]+$','','g'))),'\s+',' ','g');
 IF command IS NULL OR command='' THEN RETURN NEW; END IF;
 is_greeting:=command ~ '^(oi+|oie+|ola|olá|opa+|eae|e ai|e aí|alo|alô|bom dia|boa tarde|boa noite)( (oi+|oie+|ola|olá|opa+|bom dia|boa tarde|boa noite|tudo bem|td bem|tudo bom|como vai|amigo|amiga|pessoal|chefia|moca|moça|moco|moço))*$';
 is_confirm_word:=command IN ('sim','sim pode mandar','pode mandar','confirmo','sim confirmo','pode confirmar');
 IF NOT is_greeting AND NOT is_confirm_word AND command<>'meu pedido' AND command !~ '^confirmar [a-f0-9]{8}$' THEN RETURN NEW; END IF;
 IF NOT EXISTS(SELECT FROM bansir.order_bot_store(NEW.tenant_id,NEW.establishment_id,NEW.received_at)) THEN RETURN NEW; END IF;
 SELECT * INTO cfg FROM bansir.meta_greetings WHERE tenant_id=NEW.tenant_id AND establishment_id=NEW.establishment_id AND enabled;
 IF NOT FOUND OR cfg.bot_paused OR (cfg.recipient_filter IS NOT NULL AND cfg.recipient_filter<>NEW.phone) OR NOT bansir.meta_sender_active(NEW.tenant_id,NEW.establishment_id,cfg.sender_user_id,'settings') THEN RETURN NEW; END IF;
 IF NEW.phone=ANY(cfg.bot_excluded_phones) THEN RETURN NEW; END IF;
 IF EXISTS(SELECT 1 FROM bansir.meta_contacts WHERE tenant_id=NEW.tenant_id AND establishment_id=NEW.establishment_id AND phone=NEW.phone AND NOT opt_in) THEN RETURN NEW;END IF;
 SELECT * INTO account FROM bansir.meta_accounts WHERE tenant_id=NEW.tenant_id AND establishment_id=NEW.establishment_id AND enabled;
 IF NOT FOUND THEN RETURN NEW; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text||NEW.establishment_id::text||NEW.phone,0));
 SELECT last_queued_at INTO last_at FROM bansir.meta_greeting_contacts WHERE tenant_id=NEW.tenant_id AND establishment_id=NEW.establishment_id AND phone=NEW.phone;
 IF is_confirm_word THEN
  SELECT q.confirmation INTO answer FROM bansir.whatsapp_checkouts q WHERE q.tenant_id=NEW.tenant_id AND q.establishment_id=NEW.establishment_id
   AND q.phone=NEW.phone AND q.offer IS NOT NULL AND q.expires_at>now()
   AND position(('Código da proposta: '||upper(q.confirmation)||'.') IN coalesce((SELECT m.body FROM bansir.meta_messages m
    WHERE m.tenant_id=q.tenant_id AND m.establishment_id=q.establishment_id AND m.phone=q.phone AND m.direction='out'
     AND m.message_id LIKE 'wamid.%' AND m.received_at<NEW.received_at+interval '1 second'
    ORDER BY m.received_at DESC LIMIT 1),''))>0;
  IF answer IS NULL THEN RETURN NEW; END IF;
 ELSIF command LIKE 'confirmar %' THEN
  answer:=split_part(command,' ',2);
  IF NOT EXISTS(SELECT 1 FROM bansir.whatsapp_checkouts WHERE tenant_id=NEW.tenant_id AND establishment_id=NEW.establishment_id
   AND phone=NEW.phone AND confirmation=split_part(command,' ',2) AND offer IS NOT NULL AND expires_at>now()) THEN RETURN NEW; END IF;
 ELSIF last_at>now()-(CASE WHEN command='meu pedido' THEN interval '10 seconds' ELSE interval '24 hours' END) THEN RETURN NEW;
 END IF;
 INSERT INTO bansir.jobs(tenant_id,establishment_id,kind,dedupe_key,payload,max_attempts) VALUES(NEW.tenant_id,NEW.establishment_id,'whatsapp','greeting:'||NEW.message_id,jsonb_build_object('userId',cfg.sender_user_id,'permission','settings','action','auto-greeting','answer',answer,'phone',NEW.phone,'message',cfg.message,'metaPhoneId',account.phone_number_id,'metaWabaId',account.waba_id),5) ON CONFLICT DO NOTHING;
 INSERT INTO bansir.meta_greeting_contacts(tenant_id,establishment_id,phone,last_queued_at) VALUES(NEW.tenant_id,NEW.establishment_id,NEW.phone,now()) ON CONFLICT(tenant_id,establishment_id,phone) DO UPDATE SET last_queued_at=EXCLUDED.last_queued_at;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION bansir.queue_assistant(pid text,waba text,mid text,media text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE msg record; reason text;
BEGIN
 SELECT m.tenant_id,m.establishment_id,m.received_at,s.config,g.bot_excluded_phones,g.bot_paused,m.phone
 INTO msg FROM bansir.meta_accounts a JOIN bansir.meta_messages m USING(tenant_id,establishment_id)
 JOIN bansir.meta_greetings g USING(tenant_id,establishment_id)
 JOIN bansir.storefronts s USING(tenant_id,establishment_id)
 WHERE a.enabled AND g.enabled AND a.phone_number_id=pid AND a.waba_id=waba AND m.message_id=mid AND m.direction='in'
 AND m.received_at BETWEEN now()-interval '10 minutes' AND now()+interval '5 minutes';
 IF FOUND THEN
  IF msg.bot_paused THEN
   reason:='META_BOT_PAUSED';
  ELSIF NOT coalesce((msg.config->>'acceptingOrders')::boolean,true) OR msg.config#>>'{businessHours,enabled}' IS DISTINCT FROM 'true'
     OR NOT bansir.whatsapp_open_at(jsonb_set(msg.config,'{businessHours,ignoreWhatsappOutsideHours}','true'),msg.received_at)
     OR NOT bansir.whatsapp_open_at(jsonb_set(msg.config,'{businessHours,ignoreWhatsappOutsideHours}','true'),now()) THEN
   reason:='META_OUTSIDE_BUSINESS_HOURS';
  ELSIF NOT EXISTS(SELECT FROM bansir.cash_sessions WHERE (tenant_id,establishment_id)=(msg.tenant_id,msg.establishment_id)
     AND closed_at IS NULL AND opened_at<=msg.received_at) THEN
   reason:='META_CASH_CLOSED';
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

CREATE OR REPLACE FUNCTION bansir.queue_assistant_open(pid text,waba text,mid text,media text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE a record; m record; g record; cmd text; is_greeting boolean; is_offer_confirm boolean:=false;
BEGIN
 SELECT ma.* INTO a FROM bansir.meta_accounts ma JOIN bansir.assistant_settings st ON st.tenant_id=ma.tenant_id AND st.daily_limit>0
 WHERE ma.enabled AND ma.phone_number_id=pid AND ma.waba_id=waba;
 IF NOT FOUND THEN RETURN; END IF;
 SELECT * INTO m FROM bansir.meta_messages WHERE (tenant_id,establishment_id,message_id)=(a.tenant_id,a.establishment_id,mid)
 AND direction='in' AND received_at BETWEEN now()-interval '10 minutes' AND now()+interval '5 minutes';
 IF NOT FOUND THEN RETURN; END IF;
 cmd:=regexp_replace(lower(trim(regexp_replace(m.body,'[!?,.;:]+$','','g'))),'\s+',' ','g');
 is_greeting:=cmd ~ '^(oi+|oie+|ola|olá|opa+|eae|e ai|e aí|alo|alô|bom dia|boa tarde|boa noite)( (oi+|oie+|ola|olá|opa+|bom dia|boa tarde|boa noite|tudo bem|td bem|tudo bom|como vai|amigo|amiga|pessoal|chefia|moca|moça|moco|moço))*$';
 IF media IS NULL AND cmd IN ('sim','sim pode mandar','pode mandar','confirmo','sim confirmo','pode confirmar') THEN
  SELECT EXISTS(SELECT 1 FROM bansir.whatsapp_checkouts q WHERE q.tenant_id=a.tenant_id AND q.establishment_id=a.establishment_id
   AND q.phone=m.phone AND q.offer IS NOT NULL AND q.expires_at>now()
   AND position(('Código da proposta: '||upper(q.confirmation)||'.') IN coalesce((SELECT m2.body FROM bansir.meta_messages m2
    WHERE m2.tenant_id=q.tenant_id AND m2.establishment_id=q.establishment_id AND m2.phone=q.phone AND m2.direction='out'
     AND m2.message_id LIKE 'wamid.%' AND m2.received_at<m.received_at+interval '1 second'
    ORDER BY m2.received_at DESC LIMIT 1),''))>0) INTO is_offer_confirm;
 END IF;
 IF media IS NULL AND (cmd='' OR is_greeting OR is_offer_confirm OR cmd='meu pedido' OR cmd ~ '^confirmar [a-f0-9]{8}$') THEN RETURN; END IF;
 IF media IS NOT NULL AND media !~ '^[0-9]{5,30}$' THEN RETURN; END IF;
 SELECT * INTO g FROM bansir.meta_greetings WHERE (tenant_id,establishment_id)=(a.tenant_id,a.establishment_id) AND enabled;
 IF NOT FOUND OR g.bot_paused OR (g.recipient_filter IS NOT NULL AND g.recipient_filter<>m.phone) OR m.phone=ANY(g.bot_excluded_phones) OR NOT bansir.meta_sender_active(a.tenant_id,a.establishment_id,g.sender_user_id,'settings') THEN RETURN; END IF;
 IF EXISTS(SELECT FROM bansir.meta_contacts WHERE (tenant_id,establishment_id,phone)=(a.tenant_id,a.establishment_id,m.phone) AND NOT opt_in)
 OR NOT EXISTS(SELECT FROM bansir.order_bot_store(a.tenant_id,a.establishment_id,m.received_at)) THEN RETURN; END IF;
 INSERT INTO bansir.jobs(tenant_id,establishment_id,kind,dedupe_key,payload,max_attempts,available_at)
 VALUES(a.tenant_id,a.establishment_id,'whatsapp','assistant:'||mid,jsonb_build_object('action','assistant','phone',m.phone,'mid',mid,
 'media',media,'permission','settings','userId',g.sender_user_id,'metaPhoneId',pid,'metaWabaId',waba),3,
 CASE WHEN media IS NULL THEN now()+interval '3 seconds' ELSE now()+interval '1 second' END) ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION bansir.queue_assistant_open(text,text,text,text) FROM PUBLIC,bansir_worker,bansir_runtime;

CREATE OR REPLACE FUNCTION bansir.storefront_bot_phone() RETURNS text LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
 SELECT regexp_replace(coalesce(nullif(a.display_phone,''),sf.config->>'contactPhone'),'[^0-9]','','g')
 FROM bansir.order_bot_store(bansir.tenant_id(),bansir.establishment_id(),now()) sf
 JOIN bansir.meta_accounts a USING(tenant_id,establishment_id)
 JOIN bansir.meta_greetings g USING(tenant_id,establishment_id)
 WHERE a.enabled AND g.enabled AND NOT g.bot_paused AND g.recipient_filter IS NULL AND bansir.meta_sender_active(sf.tenant_id,sf.establishment_id,g.sender_user_id,'settings')
 AND (bansir.tenant_features()->>'whatsapp')='true'
$$;
REVOKE ALL ON FUNCTION bansir.storefront_bot_phone() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.storefront_bot_phone() TO bansir_storefront;
