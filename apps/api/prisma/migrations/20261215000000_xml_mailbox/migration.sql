-- Caixa de e-mail que recebe o XML das NF-e emitidas fora do ERP: quais empresas têm a varredura ligada (só ids; o resto é lido com o contexto da empresa).
CREATE FUNCTION list_xml_mailbox_tenants() RETURNS TABLE (tenant_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT tenant_id FROM tenant_settings WHERE key = 'fiscal.xmlMailbox' AND (value->>'enabled')::boolean IS TRUE
$$;
REVOKE ALL ON FUNCTION list_xml_mailbox_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_xml_mailbox_tenants() TO dh_app;
