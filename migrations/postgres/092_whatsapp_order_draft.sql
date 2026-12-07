ALTER TABLE bansir.whatsapp_checkouts ADD COLUMN draft jsonb, ADD COLUMN draft_until timestamptz;
CREATE FUNCTION bansir.bot_recent_orders(contact text)
RETURNS TABLE(code text,state text,created_at timestamptz) LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,bansir AS $$
 SELECT upper(left(o.id::text,8)),coalesce(t.status,o.status),o.created_at
 FROM bansir.storefront_orders o LEFT JOIN bansir.delivery_tasks t
 ON (t.tenant_id,t.establishment_id,t.sale_id)=(o.tenant_id,o.establishment_id,o.sale_id)
 WHERE (o.tenant_id,o.establishment_id,o.phone)=(bansir.tenant_id(),bansir.establishment_id(),contact)
 AND o.created_at>now()-interval '2 days' ORDER BY o.created_at DESC LIMIT 10
$$;
CREATE FUNCTION bansir.bot_gate(instant timestamptz) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,bansir AS $$
 SELECT CASE WHEN NOT EXISTS(SELECT FROM bansir.storefronts s WHERE
 (s.tenant_id,s.establishment_id)=(bansir.tenant_id(),bansir.establishment_id())
 AND coalesce((s.config->>'acceptingOrders')::boolean,true) AND s.config#>>'{businessHours,enabled}'='true'
 AND bansir.whatsapp_open_at(jsonb_set(s.config,'{businessHours,ignoreWhatsappOutsideHours}','true'),instant)
 AND bansir.whatsapp_open_at(jsonb_set(s.config,'{businessHours,ignoreWhatsappOutsideHours}','true'),now()))
 THEN 'META_OUTSIDE_BUSINESS_HOURS' WHEN NOT EXISTS(SELECT FROM bansir.cash_sessions WHERE
 (tenant_id,establishment_id)=(bansir.tenant_id(),bansir.establishment_id()) AND closed_at IS NULL AND opened_at<=instant)
 THEN 'META_CASH_CLOSED' ELSE NULL END
$$;
REVOKE ALL ON FUNCTION bansir.bot_recent_orders(text),bansir.bot_gate(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bansir.bot_recent_orders(text),bansir.bot_gate(timestamptz) TO bansir_worker;
