# Central de integrações (Fases 4 e 5)

**Estado:** infraestrutura concluída e testada (Fase 4). **Mercado Livre (Fase 5):** autorização OAuth, validação, renovação de token, importação de pedidos (reconciliação + notificações) e vínculo com produtos estão **implementados e testados contra um servidor SIMULADO — nunca contra a API real**. Por isso a matriz marca esses itens como `IMPLEMENTED_UNVERIFIED`, não `SUPPORTED`. Shopee tem autorização, renovação, pedidos, catálogo, preço e estoque implementados. A configuração e os limites da Shopee estão em [SHOPEE.md](SHOPEE.md).

**LOJEXA (Shopee, TikTok Shop e outras por uma chave só):** ver [LOJEXA.md](LOJEXA.md), com a tabela do que a API permite.

## O que existe
| Peça | Onde | Observações |
|---|---|---|
| Conexões por tenant | `marketplace_connections` | estados: não conectada → aguardando autorização → teste pendente → configuração incompleta → conectada → ativa ⇄ pausada; token expirado; erro de sincronização; desconectada |
| Credenciais | `credentials_enc` | AES-256-GCM, chave derivada por tenant (HKDF), AAD por registro, `kid` para rotação (`CREDENTIALS_KEY` + `CREDENTIALS_KEY_PREVIOUS`); nunca retornam pela API |
| Interface de conectores | `integrations/connector.ts` | `authorizeConnection`, `completeAuthorization`, `validateConnection`, `refreshAuthorization`, `revokeAuthorization`, `fetchOrders`, `fetchProducts`, `publishProduct`, `updateProduct`, `updatePrice`, `updateInventory`, `cancelListing`, `getShipment`, `processNotification`, `verifyWebhook`, `webhookEventId`. Retorno tipado `OpResult` (`UNSUPPORTED`, `NOT_IMPLEMENTED`, `NOT_CONFIGURED`, `AUTH`, `RATE_LIMIT`, `UNAVAILABLE`, `VALIDATION`, `ERROR`) — nunca um falso sucesso |
| OAuth | `/api/integrations/connections/:id/authorize` e `/api/integrations/callback` | `state` JWT assinado, expira em 10 min e é de uso único (nonce) |
| Fila | `background_jobs` + `JobWorker` | ver ADR-0006: retentativas com backoff exponencial + jitter, respeito ao `retry-after`, DLQ (`DEAD`), reprocessamento manual, recuperação de worker morto (lock > 5 min), idempotência por chave |
| Webhooks | `POST /api/webhooks/:tenantId/:connectionId` | assinatura HMAC-SHA256 (`x-dh-signature`) com segredo por conexão (mostrado uma vez, rotacionável); deduplicação por id do evento (ou hash do corpo); responde 200 rápido e processa em job; conexão pausada guarda e reprocessa ao retomar |
| Reconciliação | job `connection.reconcile` | agendado por conexão ativa (padrão 15 min, idempotente por janela); não depende de webhooks |
| Renovação de token | job `token.refresh` | enfileirado quando faltam < 10 min |
| Logs | `integration_logs` | append-only, segredos removidos (`redactSecrets`), duração, nível |
| Monitoramento | `GET /api/integrations/connections/:id` e tela **Marketplaces e integrações** | contagens de jobs/webhooks/logs, tempo de resposta, próxima execução, alertas de atenção |
| Mapeamento externo | `external_entity_mappings` | tabela pronta; usada na Fase 5 |

Regras de segurança: operações automáticas não rodam com transação aberta durante chamadas externas; erro de autorização do canal responde **424** (nunca 401, que o navegador leria como sessão do ERP expirada); criar/ativar/pausar/desconectar/reprocessar exigem `integrations.manage`.

## Mercado Livre — verificação da documentação (consulta feita em 20/10/2026)

**Limitação da consulta:** a leitura direta das páginas oficiais (developers.mercadolivre.com.br) foi bloqueada (HTTP 403 para o fetch automático; o navegador embutido falhou na checagem de política). O que está abaixo veio de **trechos das páginas oficiais retornados por busca** — fonte oficial, porém indireta. Itens marcados **[A VALIDAR]** são o contrato que implementei por conhecimento prévio e que **não foi confirmado nesta sessão**; ficam isolados em `mercado-livre.connector.ts` (comentários `[CONFIRMADO]`/`[A VALIDAR]`).

| Tema | Situação | O que o código faz |
|---|---|---|
| Domínio de autorização do Brasil | confirmado (trecho oficial) | `https://auth.mercadolivre.com.br/authorization?response_type=code&client_id=…&redirect_uri=…&state=…` |
| `redirect_uri` | confirmado: deve coincidir exatamente com o cadastrado e não pode ter parte variável | usamos `<WEB_ORIGIN>/api/integrations/callback` fixo; dados variáveis vão no `state` (JWT assinado, 10 min, uso único) |
| `state` | confirmado: recomendado e conferido na volta | idem |
| PKCE | confirmado: só se habilitado no aplicativo | `ML_USE_PKCE=true` envia `code_challenge` (S256); o verificador é derivado do `state` por HMAC (sem armazenar) |
| Troca do code / renovação | confirmado: `POST https://api.mercadolibre.com/oauth/token` com `grant_type=authorization_code` ou `refresh_token` | corpo `application/x-www-form-urlencoded` com `client_id`, `client_secret`, `code`/`refresh_token`, `redirect_uri` |
| Validade do token | confirmado que a documentação é inconsistente (exemplos de 10800 s e 21600 s) | **lemos `expires_in` da resposta**, nunca presumimos |
| Refresh token | confirmado: **uso único**, cada renovação devolve um novo e só o último vale; necessário escopo `offline_access` | gravamos o novo par a cada renovação; sem `refresh_token` na resposta a autorização é recusada com orientação |
| Pedidos | confirmado: `/orders/search?seller=<id>` com Bearer; status `payment_required`, `payment_in_process`, `partially_paid`, `paid`, `cancelled`, `invalid`; limite citado de ~100 req/min | importamos `paid`; `cancelled`/`invalid` cancelam; os demais ficam "aguardando pagamento" |
| Filtro de data, `sort`, `limit`, `offset`, `paging.total`, campos do pedido | **[A VALIDAR]** | `order.date_created.from`, `sort=date_asc`, `limit=50`, `paging.total`, `order_items[].item.seller_sku` |
| `/users/me` para validar a conta | **[A VALIDAR]** | compara o `id` com a conta autorizada |
| Notificações | confirmado: corpo com `topic`, `resource`, `user_id`, `application_id`; **responder HTTP 200 em até 500 ms** (senão o tópico pode ser desativado); buscar o recurso na API depois; existe `missed_feeds` | endpoint responde rápido e processa em job; só o `resource` é usado |
| Reentregas | **conflito entre páginas** (8 tentativas/1 h vs. 12 h) | a reconciliação periódica cobre notificações perdidas; não dependemos de webhooks |
| Assinatura das notificações (`x-signature`) | **não encontrada nos trechos consultados** | **não confiamos no corpo**: token na URL (`ML_WEBHOOK_TOKEN`) filtra chamadas e o pedido é sempre relido na API com o token do vendedor; pedido de outro vendedor é recusado |
| Revogação da autorização | **não verificada** | `revokeAuthorization` não implementado; a UI orienta revogar em "Aplicativos conectados" da conta ML |
| Aplicativo/permissões/escopos exatos para pedidos | **não verificado** | depende da configuração do seu aplicativo |

Fontes consultadas (por busca): páginas "Gestão de aplicações / autenticação e autorização", "Obtenção do access token", "Orders / Gerenciamento de vendas" e "Notificações" em developers.mercadolivre.com.br e no devsite global-selling.mercadolibre.com.

### Importação de pedidos (como funciona)
1. Notificação (`POST /api/webhooks/providers/mercado_livre/<token>`) ou reconciliação periódica (padrão 15 min; 1ª execução: últimos 7 dias, configurável) obtém pedidos.
2. Cada pedido passa pelo **livro `external_orders`** (único por conexão + id externo) → importar N vezes é seguro; o pedido de venda tem chave única (origem + referência).
3. `paid` → cria cliente do comprador (vinculado por id do comprador), resolve produtos por **vínculo do anúncio** ou **SKU idêntico** (`seller_sku`), cria o pedido (origem Marketplace) e **reserva estoque**.
4. Pendências, nunca descarte: SKU sem produto → "precisa de atenção" (vincule o anúncio e reprocesse); estoque insuficiente → pedido fica "aguardando aprovação" com o motivo; depósito não definido; comprador ausente.
5. `cancelled`/`invalid`: cancela o pedido do ERP (libera reserva) conforme a política da conexão; se já expedido, exige tratamento manual (devolução).

Não faz ainda: tarifas/comissões do canal, frete, nota fiscal, atualização de status/rastreio no canal (Fases 6-7).

### O que depende do SEU acesso (nada disto foi possível aqui)
1. Criar o aplicativo em Mercado Livre Developers (conta de desenvolvedor) → `ML_CLIENT_ID`, `ML_CLIENT_SECRET`.
2. Cadastrar no aplicativo: **URL de redirecionamento** = `<WEB_ORIGIN>/api/integrations/callback` (HTTPS público em produção; localhost não é alcançável pelo ML para notificações) e **URL de notificações** = `<WEB_ORIGIN>/api/webhooks/providers/mercado_livre/<ML_WEBHOOK_TOKEN>` com os tópicos de pedidos.
3. Habilitar o escopo `offline_access` (e leitura/escrita) e, se for o caso, PKCE (`ML_USE_PKCE=true`).
4. Uma conta de vendedor para autorizar e ao menos alguns pedidos reais/de teste.
5. Rodar o roteiro de validação abaixo e devolver o resultado para trocar os itens **[A VALIDAR]** por `[CONFIRMADO]` e promover a matriz a `SUPPORTED`.
6. Ler a documentação oficial diretamente (o acesso automatizado foi bloqueado) para fechar os itens marcados como não verificados — principalmente assinatura de notificações, revogação e limites de paginação.

### Roteiro de validação com conta real
Conectar → Testar conexão → conferir `externalAccountId`; aguardar a primeira reconciliação e comparar pedidos/valores com o painel do ML; criar um pedido de teste e conferir a notificação (tempo de resposta < 500 ms nos logs); vincular um anúncio sem SKU; cancelar um pedido no ML; forçar renovação de token (alterar `token_expires_at` no banco de homologação) e verificar o novo `refresh_token`.

## Anúncios, preços, estoque publicável e categorias por canal (Fase 5b — não depende de credenciais)

| Peça | Como funciona |
|---|---|
| Anúncio (`channel_listings`) | produto do ERP × conexão; rascunho ou vinculado a um ID de anúncio do canal (o vínculo alimenta a importação de pedidos); um anúncio do canal não pode apontar para dois produtos |
| Perfil de tarifas do canal | comissão %, pagamento %, tributos % **estimados e informados por você**, tarifa fixa, frete subsidiado, embalagem e **margem mínima** — nada é presumido; salvo com antes/depois na auditoria |
| Simulador (`POST /api/integrations/pricing/simulate`, tela **Preços e margens**) | resultado por unidade, **margem sobre a venda** e **markup sobre o custo** (distintos), preço de equilíbrio e preço recomendado para uma margem-alvo: `preço = custos fixos / (1 − %variáveis − margem)` (impossível quando %+margem ≥ 100%) |
| Preço aprovado | `PUT …/listings/:produto/price` exige `pricing.manage`, motivo, respeita o **preço mínimo do produto** e a **margem mínima do canal**, pede confirmação explícita para variação > 20% e grava histórico imutável (`price_history`) + auditoria |
| Estoque publicável | `max(0, disponível − estoque de segurança)`, limitado pelo teto de publicação; disponível = físico − reservado − bloqueado do depósito da conexão. Exemplo: 100 físico, 8 reservado, 2 bloqueado, 5 segurança → **85** |
| Sincronização (`channel.sync`) | manual ou agendada por conexão (se envio de estoque/preço estiver ligado); envia **só o que mudou** desde o último envio (idempotente); **revalida o preço no envio** (custo/tarifa podem ter mudado); falha temporária reagenda mantendo o progresso; recusa do canal marca só aquele anúncio |
| Honestidade do envio | se o conector não implementa a operação, o anúncio fica **BLOQUEADO** com o motivo; o job termina sem repetição infinita |
| Categorias (`channel_category_mappings`) | categoria do ERP → ID da categoria no canal, informado pelo usuário (a consulta automática de categorias e atributos obrigatórios depende dos conectores reais) |

Limitações: o envio de preço/estoque só foi exercitado com o conector **Sandbox**; atualização imediata a cada movimento de estoque (hoje é periódica/manual), estoque dedicado/prioridade entre canais, reserva exclusiva por canal, arredondamento de preço, agendamento de alterações e reversão automática de preço ainda não existem.

## Matriz de funcionalidades (resumo)
Shopee tem autorização, pedidos, catálogo, preço e estoque **IMPLEMENTED_UNVERIFIED**. Publicação, envios e notificações da Shopee seguem **PLANNED**. Consulte a matriz retornada por `GET /api/integrations/providers` para as capacidades atuais dos demais conectores. Antes de marcar qualquer item como `SUPPORTED` é obrigatório validar a implementação com conta real.

| Canal | Documentação oficial de partida | Dependências externas |
|---|---|---|
| Mercado Livre | https://developers.mercadolivre.com.br/pt_br/api-docs-pt-br | aplicativo registrado (client id/secret), autorização OAuth do vendedor |
| Amazon (SP-API) | https://developer-docs.amazon.com/sp-api/lang-pt_BR/docs/sp-api-endpoints | registro de desenvolvedor, aplicativo aprovado, autorização no Seller Central |
| Shopee | https://open.shopee.com/developer-guide/20 | conta Open Platform, aplicativo aprovado, Partner ID/Key e autorização de cada loja |

Datas de verificação: Mercado Livre — 20/10/2026, **parcial** (busca em páginas oficiais; leitura direta bloqueada). Shopee — 16/11/2026, guia de autorização e contratos v2 lidos pelo serviço público de documentação oficial. Detalhes em [SHOPEE.md](SHOPEE.md).

## Conector Sandbox
`SANDBOX` só existe com `ENABLE_SANDBOX_CONNECTOR=true` fora de produção (testes automatizados). Simula erros (indisponibilidade, limite de requisições, token inválido, validação) para exercitar fila, retentativas e estados. Não representa nenhum marketplace.

## Pendências da central
Notificações ao usuário (e-mail/in-app) para token expirado e falhas; mapeamento de categorias/atributos; preço por canal e margem mínima; estoque por canal (segurança, teto, reserva exclusiva); regras fiscais por canal; Redis/BullMQ (se o volume exigir); coleta de métricas externas (Prometheus).


## Galeria de canais (catálogo ampliado)
- A tela **Marketplaces** mostra 20 canais em abas (marketplaces, lojas virtuais, ERPs/integradores) com busca. **Só o Mercado Livre conecta hoje** (e ainda sem validação com conta real); os outros 19 estão **planejados**: aparecem com "Em breve", requisitos, autenticação prevista e link da documentação oficial, mas **não executam nenhuma chamada** (matriz de capacidades "planejado", e o backend responde 501 se alguém forçar a autorização).
- **Conectar em um passo** (canais disponíveis): o usuário informa o nome e o depósito de origem, é levado ao canal para autorizar e, ao voltar, o teste de conexão roda sozinho; falta apenas clicar em "Ativar".
- **Catálogo:** `apps/api/src/integrations/catalog.ts` (canal, categoria, região, autenticação prevista, documentação). Endereços de documentação conferidos como acessíveis em 20/10/2026; Americanas e Casas Bahia ficaram sem link público localizado. As formas de autenticação dos canais planejados vêm da documentação pública e **precisam ser confirmadas** antes de implementar.
- **Logotipos:** ícones genéricos do pacote simple-icons (CC0) para os canais que têm (Shopee, AliExpress, TikTok, eBay, Etsy, Shopify, WooCommerce, VTEX); os demais mostram a sigla na cor da marca. Para usar o logotipo **oficial**, coloque o arquivo em `apps/web/public/marketplaces/<chave>.svg|png` (ex.: `mercado_livre.svg`, `magalu.png`) — ele passa a ter prioridade, sem mudar código. Os logotipos pertencem aos titulares e só identificam o canal; use arquivos que você tem direito de usar.
- **Configuração dos canais:** cada conector exige credenciais e aprovação próprias. Para Shopee, configure SHOPEE_PARTNER_ID/SHOPEE_PARTNER_KEY no servidor e siga [SHOPEE.md](SHOPEE.md).


## Magalu
**Estado:** autorização, leitura de pedidos e leitura dos SKUs implementadas e testadas **só com servidor simulado** (`IMPLEMENTED_UNVERIFIED`). Publicação, preço, estoque, envios e notificações: **planejados** (nada é enviado ao Magalu).

**Confirmado nas páginas oficiais (developers.magalu.com, 21/10/2026):** login em `https://id.magalu.com/login` com `client_id`, `redirect_uri`, `scope`, `response_type=code`, `choose_tenants=true` (sellers) e `state`; token em `https://id.magalu.com/oauth/token` (`authorization_code` com JSON; `refresh_token` em formulário; code vale 10 min, uso único; `access_token` ~7200 s); API de produção `https://api.magalu.com`; rotas `GET /seller/v1/orders` e `GET /seller/v1/portfolios/skus`; escopos `open:order-order-seller:read`, `open:order-delivery-seller:read`, `open:portfolio-skus-seller:read`, `open:portfolio-prices-seller:read`, `open:portfolio-stocks-seller:read`.

**NÃO encontrado (por isso a leitura é tolerante e a validação real é obrigatória):** formato das respostas (nomes de campos), paginação, filtros de data/status, cabeçalhos extras (ex.: identificação da loja), vocabulário de status do pedido, domínio das fotos e lista de tópicos de webhook. Por isso:
- O pedido só é tratado como **pago** se o status estiver em `MAGALU_PAID_STATUSES` (vazio por padrão = nada é importado como venda; os pedidos aparecem como "aguardando pagamento" com o status real do canal no motivo). Descubra os valores com uma conta real e preencha.
- A próxima página só é seguida se a resposta trouxer `meta.links.next` do mesmo servidor.
- Fotos dos SKUs não são baixadas (domínio não confirmado).
- Sem endereço de revogação confirmado: desconectar descarta as credenciais localmente.

**Como o aplicativo é criado:** não há formulário web; usa-se a ferramenta de linha de comando **idm** (`idm login`, `idm client create --name … --redirect-uris https://SEU-DOMINIO/api/integrations/callback --scopes "…" --audience …`). O Client Secret **não pode ser recuperado depois**. Webhooks do Magalu (assinatura `X-Signature-256`, HMAC de `timestamp.corpo`) exigem assinatura em `/v1/onboarding/signup` e **não foram implementados**: os pedidos entram pela reconciliação periódica.


## Amazon (SP-API) — conexão por login e pedidos

**Estado:** autorização OAuth por login no Seller Central, validação, renovação do token e leitura de pedidos implementadas e testadas **só com servidor simulado** (`IMPLEMENTED_UNVERIFIED`; `apps/api/test/amazon.e2e-spec.ts`). O retorno testa e ativa a loja automaticamente. Catálogo, publicação, preço, estoque e envios seguem planejados.

**Configuração pelo administrador do ERP**

1. Cadastre o aplicativo público do ERP na SP-API, com as permissões de Sellers/Orders utilizadas pela integração. A liberação de clientes depende da aprovação/publicação da Amazon.
2. Configure no serviço API `AMAZON_APPLICATION_ID`, `AMAZON_LWA_CLIENT_ID` e `AMAZON_LWA_CLIENT_SECRET`.
3. Cadastre como **OAuth Login URI** `https://log.vgon.com.br/api/integrations/amazon/login`.
4. Cadastre como **OAuth Redirect URI** `https://log.vgon.com.br/api/integrations/callback`.
5. Em outras instalações, substitua o domínio pelo `WEB_ORIGIN` configurado.
6. Use `AMAZON_OAUTH_DRAFT=true` para testar a versão Draft do aplicativo. A configuração padrão usa a versão publicada.

**Como o vendedor conecta**

1. Em Integrações, escolha Amazon, informe o nome da conexão e selecione o depósito.
2. Faça login no Seller Central e conceda as permissões do aplicativo.
3. Ao retornar, o ERP testa a participação da conta no Brasil e ativa a importação automaticamente. Se houver uma pendência, a tela informa o motivo.

O retorno intermediário aceita somente endereços Amazon de confirmação do aplicativo configurado. Um cookie HttpOnly de dez minutos vincula o navegador à solicitação. O state é assinado e expirável, e seu nonce só pode ser consumido uma vez. Tokens ficam cifrados por tenant. O segredo do aplicativo público permanece no servidor. Conexões privadas já cadastradas mantêm seu formato de credenciais e a renovação.

**Documentação OAuth consultada em 17/11/2026**

- [Website Authorization Workflow](https://developer-docs.amazon/sp-api/docs/website-authorization-workflow)
- [Seller Central URLs](https://developer-docs.amazon/sp-api/docs/seller-central-urls)

**O que o conector faz:** troca o refresh token por access token (Login with Amazon, 1 h), chama `GET /sellers/v1/marketplaceParticipations` (precisa participar do marketplace do Brasil, `A2Q3Y263D00KWC`) e lê `GET /orders/v0/orders` (por data de atualização, páginas de 20, `NextToken`) e `.../{id}/orderItems`. Cabeçalho `x-amz-access-token`; sem assinatura AWS.
- Status: `Unshipped`/`PartiallyShipped`/`Shipped` → pago; `Canceled` → cancelado; `Pending` → aguardando pagamento; o resto segue como veio e fica aguardando.
- **Pedidos FBA** (a Amazon separa e envia) **ficam de fora**: não saem do seu estoque.
- Os itens só são lidos dos pedidos pagos (limite da API ≈ 1 requisição a cada 2 s); a primeira leitura traz os últimos 30 dias.
- `ItemPrice` da Amazon é o total da linha: o preço unitário é calculado (total ÷ quantidade).
- **Dados do comprador:** sem endereço/CPF (exigiria o *Restricted Data Token*, não usado). O comprador aparece pelo e-mail mascarado da Amazon.

**A validar com conta real:** limites de taxa, vocabulário de status, formato de `BuyerInfo`, o endereço regional (`sellingpartnerapi-na.amazon.com` para o Brasil) e o ID do marketplace. Variáveis de teste: `AMAZON_LWA_URL`, `AMAZON_SPAPI_BASE`, `AMAZON_MARKETPLACE_ID`, `AMAZON_ITEM_GAP_MS`.


## TikTok Shop (Open API v2, versão 202309)

**Estado:** autorização por loja, validação, renovação do token, pedidos, catálogo, **publicação**, preço, estoque, desativação de anúncio, rastreio e notificações implementados e testados **só com servidor simulado** (`IMPLEMENTED_UNVERIFIED`; `apps/api/src/integrations/tiktok.connector.ts`, `tiktok.connector.spec.ts` e `apps/api/test/tiktok.e2e-spec.ts`). Nada foi validado contra uma loja real.

**Fontes (leitura em 23/11/2026) e o que NÃO foi confirmado.** A documentação oficial (partner.tiktokshop.com) é uma aplicação de página única e não pôde ser lida. Usamos o código do SDK comunitário EcomPHP/tiktokshop-php (assinatura, endereços, caminhos, versão 202309, cabeçalho `x-tts-access-token`, regras de `shop_cipher`) e a referência de webhooks da Hookdeck. **Os nomes dos campos das respostas e dos corpos de preço/estoque/criação de produto vêm da memória** e estão marcados `[A VALIDAR]` no código: nenhuma fonte lida os traz. A leitura é tolerante e nunca inventa dados.

**Custo:** o acesso à API para integrar a própria loja não tem mensalidade conhecida; confira os termos vigentes no Partner Center. A disponibilidade da API para o Brasil não foi confirmada em fonte oficial (o TikTok Shop abriu no Brasil em 08/05/2025; o cadastro mostra quais mercados o seu CNPJ pode usar).

**O que você precisa pegar (Partner Center):**
1. Conta de desenvolvedor no Partner Center e um **aplicativo** (App & Service) aprovado, com os escopos de pedidos, produtos, logística e autorização.
2. **App Key** e **App Secret** → `TIKTOK_APP_KEY` e `TIKTOK_APP_SECRET` na API.
3. No aplicativo, cadastre como endereço de retorno da autorização: `https://SEU-DOMINIO/api/integrations/callback`.
4. Para receber avisos, cadastre o endereço do webhook: `https://SEU-DOMINIO/api/webhooks/providers/TIKTOK_SHOP/<TIKTOK_WEBHOOK_TOKEN>` (defina `TIKTOK_WEBHOOK_TOKEN` na API). Sem webhook, os pedidos entram pela sincronização periódica.
5. Se o Partner Center der um link de autorização com `service_id`, defina `TIKTOK_SERVICE_ID`.

**Como conecta:** Marketplaces → TikTok Shop → Conectar → o vendedor autoriza **uma loja do Brasil** → o sistema troca o código por token (GET sem assinatura em `auth.tiktok-shops.com/api/v2/token/get`), lê a loja (`GET /authorization/202309/shops`) e guarda token, `shop_id` e `shop_cipher` cifrados. Depois: Testar → Ativar.

**Assinatura das chamadas:** parâmetros da URL (menos `sign` e `access_token`) em ordem alfabética, `chave+valor`, caminho na frente, corpo no fim (exceto envio de arquivo), tudo envolvido pelo App Secret e assinado com HMAC-SHA256 em hexadecimal; token no cabeçalho `x-tts-access-token`; `shop_cipher` na URL (menos nos caminhos de autorização). O teste e2e recalcula a assinatura de forma independente.

| Capacidade | Como funciona |
|---|---|
| Pedidos | `POST /order/202309/orders/search` por data de atualização (janela de 7 dias na primeira leitura), páginas de 50 com `page_token`; se vier sem as linhas, relê por `GET /order/202309/orders?ids=`. Cada unidade é uma linha: o sistema agrupa por SKU. `AWAITING_SHIPMENT`, `PARTIALLY_SHIPPING`, `AWAITING_COLLECTION`, `IN_TRANSIT`, `DELIVERED`, `COMPLETED` → pago; `CANCELLED` → cancelado; `UNPAID` e `ON_HOLD` (em análise) ficam aguardando. Só BRL. |
| Catálogo | `POST /product/202309/products/search` (um anúncio por SKU, identificado por `product_id:sku_id`); a descrição, a marca e as fotos vêm da leitura completa (`GET /product/202309/products/{id}`). |
| Preço / estoque | `POST …/products/{id}/prices/update` e `…/inventory/update`. O SKU e o depósito são lidos do produto; sem depósito, usa o padrão da loja (`GET /logistics/202309/warehouses`). Entra na sincronização normal (só reenvia o que mudou). |
| Publicação | Envia as fotos (`images/upload`, multipart) e cria o produto (`POST …/products`) com título, descrição, categoria, preço, estoque, peso e medidas. Antes procura o mesmo SKU no canal (nunca cria em duplicidade). **Cada categoria pode exigir atributos próprios** que o sistema não conhece: o canal recusa e a mensagem dele é mostrada; atributos podem ser informados na configuração do anúncio (`productAttributes`). |
| Desativar anúncio | `POST …/products/deactivate`. |
| Rastreio | Leitura em `GET /fulfillment/202309/orders/{id}/tracking`. **Não** confirma o envio no canal (feito no Seller Center). |
| Notificações | Cabeçalho `Authorization` = HMAC-SHA256 hexadecimal de `app_key + corpo cru` com o App Secret (sem `Bearer`), conferido em tempo constante; o token da URL filtra chamadas aleatórias. Tipos: `1` pedido (o sistema **relê** o pedido na API; o corpo não é fonte de verdade), `6` vendedor revogou (a conexão fica "autorização expirada"), `7` autorização perto de vencer. Duplicados são descartados por `tts_notification_id`. A TikTok tenta de novo 4 vezes e depois desiste: a sincronização periódica recupera o que faltar. |

**Renovação do token:** a conexão usa o mesmo cuidado da Shopee (uma renovação por vez), porque o refresh token pode ser trocado a cada uso.

**A validar com loja real:** nomes dos campos das respostas (pedido, produto, loja, token), formato de `access_token_expire_in`, corpos de preço/estoque/criação, depósito padrão, valor de `region` do Brasil, se a busca de produtos aceita `status: ALL`, e se o Brasil usa o mesmo endereço `open-api.tiktokglobalshop.com`. Variáveis de teste (só com `NODE_ENV=test`): `TIKTOK_API_BASE`, `TIKTOK_AUTH_BASE`.
