CREATE TABLE bansir.whatsapp_manual_reply (
 tenant_id uuid NOT NULL, establishment_id uuid NOT NULL, phone text NOT NULL, sent_at timestamptz NOT NULL,
 PRIMARY KEY(tenant_id,establishment_id,phone),
 FOREIGN KEY(tenant_id,establishment_id) REFERENCES bansir.establishments(tenant_id,id)
);
ALTER TABLE bansir.whatsapp_manual_reply ENABLE ROW LEVEL SECURITY;
ALTER TABLE bansir.whatsapp_manual_reply FORCE ROW LEVEL SECURITY;
CREATE POLICY manual_reply_worker ON bansir.whatsapp_manual_reply FOR SELECT TO bansir_worker
 USING(tenant_id=bansir.tenant_id() AND establishment_id=bansir.establishment_id());
GRANT SELECT ON bansir.whatsapp_manual_reply TO bansir_worker;

CREATE FUNCTION bansir.record_whatsapp_manual_reply() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,bansir AS $$
BEGIN
 IF NEW.direction='out' AND NEW.status='manual_echo' AND NEW.job_id IS NULL
 AND NEW.received_at>now()-interval '30 minutes' THEN
  INSERT INTO bansir.whatsapp_manual_reply VALUES(NEW.tenant_id,NEW.establishment_id,NEW.phone,least(NEW.received_at,now()))
  ON CONFLICT(tenant_id,establishment_id,phone) DO UPDATE SET sent_at=greatest(whatsapp_manual_reply.sent_at,EXCLUDED.sent_at);
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION bansir.record_whatsapp_manual_reply() FROM PUBLIC;
CREATE TRIGGER record_whatsapp_manual_reply AFTER INSERT ON bansir.meta_messages
FOR EACH ROW WHEN (NEW.status='manual_echo') EXECUTE FUNCTION bansir.record_whatsapp_manual_reply();
