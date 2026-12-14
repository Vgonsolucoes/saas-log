-- Central de Marketplaces: pedidos com marketplace de origem, histórico de situação, anúncios ligados a SKUs do hub,
-- saldo lido no canal e aviso imediato aos canais quando o disponível muda.

-- ───────── pedidos
ALTER TABLE external_orders
  ADD COLUMN marketplace text, ADD COLUMN order_number text, ADD COLUMN stage text, ADD COLUMN status_label text, ADD COLUMN hub_order_id text,
  ADD COLUMN store_id text, ADD COLUMN store_name text, ADD COLUMN ordered_at timestamp(3), ADD COLUMN paid_at timestamp(3), ADD COLUMN channel_updated_at timestamp(3),
  ADD COLUMN total numeric(14,2), ADD COLUMN shipping_fee numeric(14,2), ADD COLUMN discount numeric(14,2), ADD COLUMN carrier text, ADD COLUMN tracking_code text,
  ADD COLUMN last_checked_at timestamp(3), ADD COLUMN resolved_at timestamp(3), ADD COLUMN resolved_by_id uuid;

-- Pedidos já importados: o marketplace é o canal da conexão; total e data vêm do que o canal enviou.
UPDATE external_orders o SET marketplace = c.provider, order_number = o.external_id,
  total = CASE WHEN jsonb_typeof(o.payload->'total') = 'number' THEN (o.payload->>'total')::numeric(14,2) END,
  ordered_at = CASE WHEN o.payload->>'createdAt' ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$' THEN (o.payload->>'createdAt')::timestamptz AT TIME ZONE 'UTC' ELSE o.created_at END
  FROM marketplace_connections c WHERE c.id = o.connection_id;

ALTER TABLE external_orders ALTER COLUMN marketplace SET NOT NULL, ALTER COLUMN order_number SET NOT NULL;
CREATE UNIQUE INDEX external_orders_tenant_id_id_key ON external_orders (tenant_id, id);
CREATE INDEX external_orders_tenant_id_ordered_at_idx ON external_orders (tenant_id, ordered_at);

CREATE TABLE external_order_events (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  external_order_id uuid NOT NULL,
  external_status text,
  status_label text,
  status text NOT NULL,
  reason text,
  channel_at timestamp(3),
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT external_order_events_tenant_id_external_order_id_fkey FOREIGN KEY (tenant_id, external_order_id) REFERENCES external_orders (tenant_id, id) ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX external_order_events_tenant_id_external_order_id_idx ON external_order_events (tenant_id, external_order_id);
GRANT SELECT, INSERT ON external_order_events TO dh_app; -- só inclusão
GRANT USAGE ON SEQUENCE external_order_events_id_seq TO dh_app;

-- ───────── anúncios
CREATE TABLE channel_item_links (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  external_id text NOT NULL,
  item_external_id text NOT NULL,
  marketplace text NOT NULL,
  store_id text,
  store_name text,
  listing_id text,
  variation_id text,
  listing_sku text,
  quantity_factor integer NOT NULL DEFAULT 1 CHECK (quantity_factor >= 1),
  last_seen_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT channel_item_links_tenant_id_connection_id_fkey FOREIGN KEY (tenant_id, connection_id) REFERENCES marketplace_connections (tenant_id, id) ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX channel_item_links_connection_id_external_id_key ON channel_item_links (connection_id, external_id);
CREATE INDEX channel_item_links_tenant_id_connection_id_item_external_id_idx ON channel_item_links (tenant_id, connection_id, item_external_id);
CREATE INDEX channel_item_links_connection_id_marketplace_listing_id_idx ON channel_item_links (connection_id, marketplace, listing_id);
GRANT SELECT, INSERT, UPDATE, DELETE ON channel_item_links TO dh_app;

ALTER TABLE channel_listings ADD COLUMN remote_qty integer, ADD COLUMN remote_state jsonb, ADD COLUMN remote_checked_at timestamp(3);
CREATE INDEX channel_listings_tenant_id_product_id_idx ON channel_listings (tenant_id, product_id);

ALTER TABLE external_order_events ENABLE ROW LEVEL SECURITY; ALTER TABLE external_order_events FORCE ROW LEVEL SECURITY;
ALTER TABLE channel_item_links ENABLE ROW LEVEL SECURITY;    ALTER TABLE channel_item_links FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON external_order_events TO dh_app USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
CREATE POLICY tenant_isolation ON channel_item_links TO dh_app USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

-- ───────── saldo mudou → avisar os canais
-- Caixa de saída gravada na MESMA transação do movimento: se a venda é desfeita, o aviso também é. Só inserções simples,
-- sem chave única, para que duas vendas simultâneas nunca esperem uma pela outra por causa do aviso.
-- O papel da aplicação não lê nem grava aqui: só as duas funções abaixo.
CREATE TABLE channel_stock_changes (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  product_id uuid NOT NULL,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE channel_stock_changes ENABLE ROW LEVEL SECURITY; ALTER TABLE channel_stock_changes FORCE ROW LEVEL SECURITY;

CREATE FUNCTION stock_balance_changed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.on_hand - NEW.reserved - NEW.blocked = OLD.on_hand - OLD.reserved - OLD.blocked THEN RETURN NULL; END IF;
  INSERT INTO channel_stock_changes (tenant_id, connection_id, product_id)
  SELECT c.tenant_id, c.id, NEW.product_id
  FROM channel_listings l JOIN marketplace_connections c ON c.id = l.connection_id AND c.tenant_id = l.tenant_id
  WHERE l.tenant_id = NEW.tenant_id AND l.product_id = NEW.product_id AND l.status = 'LINKED' AND l.external_item_id IS NOT NULL
    AND c.warehouse_id = NEW.warehouse_id AND c.status IN ('ACTIVE', 'SYNC_ERROR') AND c.config->>'stockSync' = 'true';
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION stock_balance_changed() FROM PUBLIC;
CREATE TRIGGER stock_balance_changed AFTER INSERT OR UPDATE ON stock_balances FOR EACH ROW EXECUTE FUNCTION stock_balance_changed();

-- Junta as mudanças pendentes em uma tarefa por conexão, só com os produtos que mudaram. Com uma tentativa anterior à espera
-- (canal fora do ar), não empilha outra: a conferência periódica completa cobre esses produtos.
CREATE FUNCTION enqueue_channel_stock_jobs(p_limit int) RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH picked AS (
    DELETE FROM channel_stock_changes WHERE id IN (SELECT id FROM channel_stock_changes ORDER BY id LIMIT p_limit FOR UPDATE SKIP LOCKED) RETURNING *
  ), grouped AS (
    SELECT p.tenant_id, p.connection_id, max(p.id) AS last_id, jsonb_agg(DISTINCT p.product_id) AS products
    FROM picked p JOIN marketplace_connections c ON c.id = p.connection_id AND c.status IN ('ACTIVE', 'SYNC_ERROR')
    WHERE NOT EXISTS (SELECT 1 FROM background_jobs j WHERE j.connection_id = p.connection_id AND j.type = 'channel.sync' AND j.status = 'QUEUED' AND j.attempts > 0)
    GROUP BY p.tenant_id, p.connection_id
  ), ins AS (
    INSERT INTO background_jobs (id, tenant_id, connection_id, type, payload, idempotency_key)
    SELECT gen_random_uuid(), tenant_id, connection_id, 'channel.sync', jsonb_build_object('productIds', products), 'sync-stock:' || connection_id || ':' || last_id FROM grouped
    ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING 1
  ) SELECT count(*)::int FROM ins;
$$;
REVOKE ALL ON FUNCTION enqueue_channel_stock_jobs(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION enqueue_channel_stock_jobs(int) TO dh_app;
