-- When the assistant hands a customer to the team, pause the bot for that contact (30 min, same window as a human reply)
-- and notify the configured sender user in the panel.
CREATE FUNCTION bansir.assistant_handoff(p text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE t uuid:=bansir.tenant_id(); e uuid:=bansir.establishment_id(); uid uuid; nid uuid:=gen_random_uuid(); who text; ttl text:='WhatsApp: cliente pediu atendimento'; msg text;
BEGIN
 IF t IS NULL OR e IS NULL OR p !~ '^[0-9]{10,15}$' THEN RETURN; END IF;
 INSERT INTO bansir.whatsapp_manual_reply(tenant_id,establishment_id,phone,sent_at) VALUES(t,e,p,now())
 ON CONFLICT(tenant_id,establishment_id,phone) DO UPDATE SET sent_at=now();
 SELECT sender_user_id INTO uid FROM bansir.meta_greetings WHERE (tenant_id,establishment_id)=(t,e);
 IF uid IS NULL THEN RETURN; END IF;
 IF EXISTS(SELECT 1 FROM bansir.notifications WHERE (tenant_id,establishment_id,user_id)=(t,e,uid) AND metadata->>'handoffPhone'=p AND created_at>now()-interval '30 minutes') THEN RETURN; END IF;
 SELECT name INTO who FROM bansir.customers WHERE tenant_id=t AND establishment_id=e AND bansir.customer_lookup_phone(phone,import_metadata)=p ORDER BY created_at LIMIT 1;
 msg:='Cliente '||coalesce(who,'sem cadastro')||' (+'||p||') precisa de atendimento humano na conversa do WhatsApp. O robô ficará pausado neste contato por 30 minutos.';
 INSERT INTO bansir.notifications(tenant_id,establishment_id,id,user_id,title,body,metadata) VALUES(t,e,nid,uid,ttl,msg,jsonb_build_object('handoffPhone',p));
 INSERT INTO bansir.jobs(tenant_id,establishment_id,kind,dedupe_key,payload,max_attempts)
 VALUES(t,e,'notification','handoff:'||nid,jsonb_build_object('notificationId',nid,'userId',uid,'title',ttl,'body',msg),5) ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION bansir.assistant_handoff(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.assistant_handoff(text) TO bansir_worker;
