-- One short-lived conversation per customer and establishment.
CREATE TABLE bansir.whatsapp_checkouts (
 tenant_id uuid NOT NULL, establishment_id uuid NOT NULL, phone text NOT NULL,
 proof_hash text UNIQUE, profile jsonb NOT NULL, offer jsonb, confirmation text,
 expires_at timestamptz NOT NULL,
 PRIMARY KEY (tenant_id,establishment_id,phone),
 FOREIGN KEY (tenant_id,establishment_id) REFERENCES bansir.establishments(tenant_id,id)
);
ALTER TABLE bansir.whatsapp_checkouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE bansir.whatsapp_checkouts FORCE ROW LEVEL SECURITY;
CREATE POLICY checkout_worker ON bansir.whatsapp_checkouts TO bansir_worker
 USING (tenant_id=bansir.tenant_id() AND establishment_id=bansir.establishment_id())
 WITH CHECK (tenant_id=bansir.tenant_id() AND establishment_id=bansir.establishment_id());
GRANT SELECT,INSERT,UPDATE ON bansir.whatsapp_checkouts TO bansir_worker;
-- Run public catalog and order operations under exactly the existing public checkout policies.
GRANT bansir_storefront TO bansir_worker;

CREATE FUNCTION bansir.redeem_order_profile(proof text) RETURNS jsonb LANGUAGE sql SECURITY DEFINER
 SET search_path=pg_catalog,bansir AS $$
 UPDATE bansir.whatsapp_checkouts SET proof_hash=NULL
 WHERE proof_hash=proof AND expires_at>now() AND tenant_id=bansir.tenant_id() AND establishment_id=bansir.establishment_id()
 RETURNING jsonb_build_object('phone',phone,'details',profile)
$$;
REVOKE ALL ON FUNCTION bansir.redeem_order_profile(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.redeem_order_profile(text) TO bansir_storefront;

-- The exact same predicate gates the webhook and the worker, including overnight shifts.
CREATE FUNCTION bansir.order_bot_store(t uuid,e uuid,instant timestamptz) RETURNS SETOF bansir.storefronts
 LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
 SELECT sf.* FROM bansir.storefronts sf
 WHERE (sf.tenant_id,sf.establishment_id)=(t,e) AND bansir.storefront_enabled(t,e)
 AND (sf.config#>>'{businessHours,enabled}')='true'
 AND coalesce((sf.config->>'acceptingOrders')::boolean,true)
 AND bansir.whatsapp_open_at(jsonb_set(sf.config,'{businessHours,ignoreWhatsappOutsideHours}','true'),instant)
 AND bansir.whatsapp_open_at(jsonb_set(sf.config,'{businessHours,ignoreWhatsappOutsideHours}','true'),clock_timestamp())
 AND EXISTS(SELECT 1 FROM bansir.cash_sessions cash WHERE (cash.tenant_id,cash.establishment_id)=(t,e)
   AND cash.closed_at IS NULL AND cash.opened_at<=instant LIMIT 1 FOR SHARE)
$$;
REVOKE ALL ON FUNCTION bansir.order_bot_store(uuid,uuid,timestamptz) FROM PUBLIC;
-- The worker may only request its current unit.
CREATE FUNCTION bansir.current_order_bot_store(instant timestamptz) RETURNS TABLE(slug text, config jsonb)
 LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
 SELECT s.slug,s.config FROM bansir.order_bot_store(bansir.tenant_id(),bansir.establishment_id(),instant) s
$$;
REVOKE ALL ON FUNCTION bansir.current_order_bot_store(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.current_order_bot_store(timestamptz) TO bansir_worker;

CREATE INDEX storefront_confirmed_customer ON bansir.storefront_orders(tenant_id,establishment_id,customer_id,created_at DESC) WHERE status='accepted';
CREATE FUNCTION bansir.order_bot_customer(contact text) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,bansir AS $$
 WITH matches AS (
  SELECT id,name,address FROM bansir.customers WHERE tenant_id=bansir.tenant_id() AND establishment_id=bansir.establishment_id()
  AND active AND bansir.customer_lookup_phone(phone,import_metadata)=contact LIMIT 2
 ), customer AS (SELECT * FROM matches WHERE (SELECT count(*) FROM matches)=1),
 last_delivery AS (
  SELECT o.delivery_address,o.delivery_location,o.zone_id,o.requested_payment FROM bansir.storefront_orders o JOIN customer c ON c.id=o.customer_id
  WHERE o.tenant_id=bansir.tenant_id() AND o.establishment_id=bansir.establishment_id() AND o.phone=contact AND o.status='accepted'
  AND o.fulfillment='delivery' ORDER BY o.created_at DESC,o.id LIMIT 1
 ), recent_sales AS (
  SELECT s.id,s.created_at FROM bansir.sales s JOIN customer c ON c.id=s.customer_id
  WHERE s.tenant_id=bansir.tenant_id() AND s.establishment_id=bansir.establishment_id()
  AND NOT EXISTS(SELECT 1 FROM bansir.sale_cancellations x WHERE (x.tenant_id,x.establishment_id,x.sale_id)=(s.tenant_id,s.establishment_id,s.id))
  ORDER BY s.created_at DESC,s.id LIMIT 50
 ), baskets AS (
  SELECT r.id,r.created_at,jsonb_agg(jsonb_build_object('productId',i.product_id,'quantity',i.quantity) ORDER BY i.product_id) AS items
  FROM recent_sales r JOIN bansir.sale_items i ON i.sale_id=r.id AND i.tenant_id=bansir.tenant_id() AND i.establishment_id=bansir.establishment_id()
  GROUP BY r.id,r.created_at
 ), usual AS (
  SELECT items FROM baskets GROUP BY items ORDER BY count(*) DESC,max(created_at) DESC,items LIMIT 1
 )
 SELECT jsonb_build_object('name',c.name,'address',coalesce(nullif(d.delivery_address,''),c.address),'location',d.delivery_location,
  'zoneId',d.zone_id,'payment',d.requested_payment,'items',(SELECT items FROM usual))
 FROM customer c LEFT JOIN last_delivery d ON true
$$;
REVOKE ALL ON FUNCTION bansir.order_bot_customer(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.order_bot_customer(text) TO bansir_worker;

CREATE OR REPLACE FUNCTION bansir.queue_meta_greeting() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
DECLARE cfg record;account record;last_at timestamptz;command text;answer text;
BEGIN
 IF NEW.direction<>'in' OR NEW.status<>'received' OR NEW.received_at<now()-interval '10 minutes' OR NEW.received_at>now()+interval '5 minutes' THEN RETURN NEW; END IF;
 command:=lower(trim(regexp_replace(NEW.body,'[!?.]+$','','g')));
 IF command IS NULL OR (command NOT IN ('ola','olá','oi','bom dia','boa tarde','boa noite','meu pedido','sim') AND command !~ '^confirmar [a-f0-9]{8}$') THEN RETURN NEW; END IF;
 IF NOT EXISTS(SELECT FROM bansir.order_bot_store(NEW.tenant_id,NEW.establishment_id,NEW.received_at)) THEN RETURN NEW; END IF;
 SELECT * INTO cfg FROM bansir.meta_greetings WHERE tenant_id=NEW.tenant_id AND establishment_id=NEW.establishment_id AND enabled;
 IF NOT FOUND OR(cfg.recipient_filter IS NOT NULL AND cfg.recipient_filter<>NEW.phone) OR NOT bansir.meta_sender_active(NEW.tenant_id,NEW.establishment_id,cfg.sender_user_id,'settings') THEN RETURN NEW; END IF;
 IF EXISTS(SELECT 1 FROM bansir.meta_contacts WHERE tenant_id=NEW.tenant_id AND establishment_id=NEW.establishment_id AND phone=NEW.phone AND NOT opt_in) THEN RETURN NEW;END IF;
 SELECT * INTO account FROM bansir.meta_accounts WHERE tenant_id=NEW.tenant_id AND establishment_id=NEW.establishment_id AND enabled;
 IF NOT FOUND THEN RETURN NEW; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text||NEW.establishment_id::text||NEW.phone,0));
 SELECT last_queued_at INTO last_at FROM bansir.meta_greeting_contacts WHERE tenant_id=NEW.tenant_id AND establishment_id=NEW.establishment_id AND phone=NEW.phone;
 IF command='sim' THEN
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

CREATE FUNCTION bansir.storefront_bot_phone() RETURNS text LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,bansir AS $$
 SELECT regexp_replace(coalesce(nullif(a.display_phone,''),sf.config->>'contactPhone'),'[^0-9]','','g')
 FROM bansir.order_bot_store(bansir.tenant_id(),bansir.establishment_id(),now()) sf
 JOIN bansir.meta_accounts a USING(tenant_id,establishment_id)
 JOIN bansir.meta_greetings g USING(tenant_id,establishment_id)
 WHERE a.enabled AND g.enabled AND g.recipient_filter IS NULL AND bansir.meta_sender_active(sf.tenant_id,sf.establishment_id,g.sender_user_id,'settings')
 AND (bansir.tenant_features()->>'whatsapp')='true'
$$;
REVOKE ALL ON FUNCTION bansir.storefront_bot_phone() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.storefront_bot_phone() TO bansir_storefront;
