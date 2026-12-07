-- LangGraph persistent state & checkpoint storage scoped by tenant and establishment RLS.
CREATE TABLE bansir.assistant_checkpoints (
 tenant_id uuid NOT NULL,
 establishment_id uuid NOT NULL,
 thread_id text NOT NULL,
 checkpoint_ns text NOT NULL DEFAULT '',
 checkpoint_id text NOT NULL,
 parent_checkpoint_id text,
 checkpoint jsonb NOT NULL,
 metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (tenant_id, establishment_id, thread_id, checkpoint_ns, checkpoint_id),
 FOREIGN KEY (tenant_id, establishment_id) REFERENCES bansir.establishments(tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE bansir.assistant_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE bansir.assistant_checkpoints FORCE ROW LEVEL SECURITY;
CREATE POLICY assistant_checkpoints_worker ON bansir.assistant_checkpoints TO bansir_worker
 USING (tenant_id = bansir.tenant_id() AND establishment_id = bansir.establishment_id())
 WITH CHECK (tenant_id = bansir.tenant_id() AND establishment_id = bansir.establishment_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON bansir.assistant_checkpoints TO bansir_worker;

CREATE TABLE bansir.assistant_checkpoint_writes (
 tenant_id uuid NOT NULL,
 establishment_id uuid NOT NULL,
 thread_id text NOT NULL,
 checkpoint_ns text NOT NULL DEFAULT '',
 checkpoint_id text NOT NULL,
 task_id text NOT NULL,
 idx integer NOT NULL,
 channel text NOT NULL,
 value jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (tenant_id, establishment_id, thread_id, checkpoint_ns, checkpoint_id, task_id, idx),
 FOREIGN KEY (tenant_id, establishment_id) REFERENCES bansir.establishments(tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE bansir.assistant_checkpoint_writes ENABLE ROW LEVEL SECURITY;
ALTER TABLE bansir.assistant_checkpoint_writes FORCE ROW LEVEL SECURITY;
CREATE POLICY assistant_checkpoint_writes_worker ON bansir.assistant_checkpoint_writes TO bansir_worker
 USING (tenant_id = bansir.tenant_id() AND establishment_id = bansir.establishment_id())
 WITH CHECK (tenant_id = bansir.tenant_id() AND establishment_id = bansir.establishment_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON bansir.assistant_checkpoint_writes TO bansir_worker;

-- Allow natural multi-turn LangGraph conversations (up to 30 turns/hour per phone) while keeping the tenant daily budget strict.
CREATE OR REPLACE FUNCTION bansir.reserve_assistant(j uuid, p text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE t uuid:=bansir.tenant_id(); e uuid:=bansir.establishment_id(); allowed boolean;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('assistant-budget:'||t::text,0));
 SELECT count(*) FILTER(WHERE created_at>=date_trunc('day',now(),'UTC'))<bansir.assistant_limit()
    AND count(*) FILTER(WHERE phone=p AND created_at>now()-interval '1 hour')<30 INTO allowed
 FROM bansir.assistant_calls WHERE tenant_id=t AND reserved AND created_at>=least(date_trunc('day',now(),'UTC'),now()-interval '1 hour');
 INSERT INTO bansir.assistant_calls(job_id,tenant_id,establishment_id,phone,reserved,error_code)
 VALUES(j,t,e,p,allowed,CASE WHEN NOT allowed THEN 'AI_LIMIT' END) ON CONFLICT DO NOTHING;
 RETURN FOUND AND allowed;
END $$;

-- Read open draft items from LangGraph checkpoint (with fallback to whatsapp_checkouts) when notifying the team on handoff.
CREATE OR REPLACE FUNCTION bansir.assistant_handoff(p text, motivo text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE t uuid:=bansir.tenant_id(); e uuid:=bansir.establishment_id(); uid uuid; nid uuid:=gen_random_uuid(); who text; draft_data jsonb; items_text text; ttl text:='WhatsApp: cliente pediu atendimento'; msg text;
BEGIN
 IF t IS NULL OR e IS NULL OR p !~ '^[0-9]{10,15}$' THEN RETURN; END IF;
 INSERT INTO bansir.whatsapp_manual_reply(tenant_id,establishment_id,phone,sent_at) VALUES(t,e,p,now())
 ON CONFLICT(tenant_id,establishment_id,phone) DO UPDATE SET sent_at=now();
 SELECT sender_user_id INTO uid FROM bansir.meta_greetings WHERE (tenant_id,establishment_id)=(t,e);
 IF uid IS NULL THEN RETURN; END IF;
 IF EXISTS(SELECT 1 FROM bansir.notifications WHERE (tenant_id,establishment_id,user_id)=(t,e,uid) AND metadata->>'handoffPhone'=p AND created_at>now()-interval '30 minutes') THEN RETURN; END IF;
 SELECT name INTO who FROM bansir.customers WHERE tenant_id=t AND establishment_id=e AND bansir.customer_lookup_phone(phone,import_metadata)=p ORDER BY created_at LIMIT 1;
 msg:='Cliente '||coalesce(who,'sem cadastro')||' (+'||p||') precisa de atendimento humano na conversa do WhatsApp. O robô ficará pausado neste contato por 30 minutos.';
 SELECT cp.checkpoint #> '{channel_values,draft}' INTO draft_data
 FROM bansir.assistant_checkpoints cp
 WHERE (cp.tenant_id,cp.establishment_id)=(t,e) AND cp.thread_id=(t::text||':'||e::text||':'||p) AND cp.checkpoint_ns=''
 ORDER BY cp.checkpoint_id DESC LIMIT 1;
 IF draft_data IS NULL OR jsonb_typeof(draft_data->'items') <> 'array' THEN
  SELECT draft INTO draft_data FROM bansir.whatsapp_checkouts WHERE (tenant_id,establishment_id,phone)=(t,e,p) AND draft_until>now();
 END IF;
 IF draft_data IS NOT NULL AND jsonb_typeof(draft_data->'items') = 'array' THEN
  SELECT string_agg((item->>'quantity')||' × '||coalesce(pr.name,item->>'name','produto'),', ') INTO items_text
  FROM jsonb_array_elements(draft_data->'items') AS item
  LEFT JOIN bansir.products pr ON pr.tenant_id=t AND pr.establishment_id=e AND pr.id::text=item->>'productId';
 END IF;
 msg:=msg||' Motivo: '||CASE WHEN motivo='AI_PROVIDER_LIMIT' THEN 'limite temporário do provedor de IA' WHEN motivo='AI_LIMIT' THEN 'limite do assistente atingido' ELSE 'solicitação de atendimento ou revisão pela equipe' END
 ||coalesce('. Pedido em aberto: '||items_text,'');
 INSERT INTO bansir.notifications(tenant_id,establishment_id,id,user_id,title,body,metadata) VALUES(t,e,nid,uid,ttl,msg,jsonb_build_object('handoffPhone',p,'motivo',motivo,'rascunho',draft_data));
 INSERT INTO bansir.jobs(tenant_id,establishment_id,kind,dedupe_key,payload,max_attempts)
 VALUES(t,e,'notification','handoff:'||nid,jsonb_build_object('notificationId',nid,'userId',uid,'title',ttl,'body',msg),5) ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION bansir.assistant_handoff(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.assistant_handoff(text,text) TO bansir_worker;
