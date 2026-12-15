# Central de Marketplaces via LOJEXA

**Estado:** implementado e testado contra um servidor simulado que segue a documentação oficial (https://lojexa.com/docs, API v1.4). **Ainda não validado com uma conta real**: a LOJEXA não tem ambiente de testes, então a primeira conexão real é a validação. Até lá, o conector fica marcado como "sem validação com conta real".

## Onde está
| Parte | Arquivo |
|---|---|
| Conector (única parte que conhece a LOJEXA) | `apps/api/src/integrations/lojexa.connector.ts` |
| Leitura de produtos e anúncios, associação por SKU | `hub-catalog.service.ts` |
| Pedidos → venda do ERP | `order-import.service.ts` (o mesmo dos canais diretos) |
| Estoque → canal | `channel-catalog.service.ts` e `marketplace.ts` (`planStock`) |
| Painel, pedidos, anúncios e estoque | `marketplaces.service.ts`, rotas `/api/marketplaces/*` |
| Telas | `apps/web/src/app/(app)/marketplaces/*` e `/integracoes` (aba Conexões) |

A arquitetura é a que o ERP já tinha: NestJS, Prisma e a fila durável `background_jobs` no PostgreSQL, com repetição crescente, tarefas mortas e reprocessamento. Não há Redis nem serviço paralelo. Pedidos continuam em `sales_orders` e saldo em `stock_balances`.

## O que a API permite
| Recurso | Situação | Como |
|---|---|---|
| Conectar por chave, uma conta por conexão e várias por empresa | Suportado | `GET /ping`; chave cifrada por empresa |
| Importar pedidos e mudanças de situação | Suportado | `GET /orders` com cursor; a cada 5 min (mínimo 2) |
| Consultar o pedido original | Suportado | `GET /orders/{id}` |
| Importar produtos, anúncios e pacotes | Suportado | `GET /produtos`, `GET /mapeamentos`; uma vez por dia ou pelo botão |
| Ligar, mudar o pacote e desligar anúncios pelo ERP | Suportado (escopo `manage:mappings`) | `POST /mapeamentos`, `DELETE /mapeamentos/{id}`: no detalhe do pedido (item sem vínculo → "Ligar anúncio") e em Marketplaces → Produtos ("Pacote", "Desligar") |
| Alterar o saldo | Suportado | `POST /estoque/ajustes`, com `Idempotency-Key` e `expected_on_hand` |
| Repasse do saldo a cada loja | **Parcial** | Só liga no painel da LOJEXA. A API informa se está ligado, não se o marketplace aceitou o número |
| Comprador | **Parcial** | Vem mascarado, sem CPF nem endereço: uma venda importada não basta para emitir NF-e ao consumidor |
| Aviso imediato de venda | Indisponível | Não há webhook; a leitura é periódica |
| Criar anúncio, alterar preço, despachar, transferir entre armazéns | Indisponível | A API não oferece |
| Ajustar kits | Indisponível | O item mostra o erro devolvido |
| Pedidos da Amazon | Indisponível | A LOJEXA não os entrega pela API; use a conexão direta |

## Regras
- **NF-e emitida pela LOJEXA:** quando o pedido chega com a nota (chave de 44 dígitos de um CNPJ da empresa), o ERP a registra em Fiscal → Notas de saída como **Autorizada**, ligada à venda, marcada "emitida pela LOJEXA". O ERP não cancela, não corrige nem faz devolução dessa nota (é na LOJEXA); quando a LOJEXA informa o cancelamento, a nota fica Cancelada aqui. "Conferir na SEFAZ" consulta a chave com o certificado do estabelecimento (emissão direta). A API da LOJEXA não entrega o XML e a SEFAZ não o devolve ao emitente: "Anexar XML" guarda o arquivo (mesma chave, assinado, com protocolo) e libera XML, DANFE e itens da nota.
- **XML por e-mail:** em Fiscal → Configuração, "XML por e-mail" recebe a caixa (IMAP) para onde a LOJEXA manda a exportação automática de NF-e. O ERP lê a caixa a cada 10 minutos, só para leitura (não apaga nem marca), aceita .xml e .zip, e anexa cada XML à nota da LOJEXA com a mesma chave. XML que chega antes da nota é tentado de novo por 7 dias. A senha fica cifrada (CREDENTIALS_KEY); a primeira leitura olha só os últimos 30 dias.
- **Ligar anúncio pelo ERP:** no item sem vínculo, informe o SKU do produto no ERP (associado a um SKU da LOJEXA nesta conexão) ou o SKU da própria LOJEXA, e quantas unidades cada venda do anúncio baixa. O ERP grava o vínculo na LOJEXA e processa o pedido de novo. Um anúncio já ligado a outro SKU é recusado pela LOJEXA (é preciso desligar antes).
- **Pedido único:** empresa + marketplace + número do pedido. Reimportar, reconectar ou ler por duas conexões não cria outra venda.
- **Baixa:** pedido pago reserva; enviado sai do físico (dá para desligar e expedir pelo ERP); cancelado libera; devolução fica pendente até alguém registrar a conferência na venda.
- **Anúncio de pacote:** a venda de 2 pacotes de 3 reserva 6 unidades.
- **Pedidos enviados antes da ativação** entram só no histórico, sem mexer no estoque.
- **Associação:** SKU idêntico e único dos dois lados é ligado sozinho (opcional). Código de barras igual pede confirmação. Nome nunca associa.
- **Um produto do ERP liga-se a um SKU da LOJEXA por conexão.** Os vários anúncios ficam ligados a esse SKU lá.
- **Qualquer mudança de saldo** grava um aviso na mesma transação (`channel_stock_changes`). Em até 10 s vira uma tarefa só com os produtos alterados. Falha no envio não desfaz a venda: fica pendente e é repetida.
- **Baixar o número é imediato; aumentar espera.** Se o saldo caiu na LOJEXA sem o ERP saber, provavelmente é uma venda ainda não lida. O ERP só repõe depois de ler os pedidos posteriores à queda.
- **NF-e:** a LOJEXA informa no pedido a nota já emitida (`invoice`: número, série, chave, origem). Ela aparece no detalhe do pedido em Marketplaces, e o ERP recusa emitir outra para a mesma venda. Como o comprador vem mascarado, a venda fica no cadastro geral da loja e o ERP também recusa emitir para ele: a nota é emitida na LOJEXA. Não preencha CPF nem endereço no cadastro geral da loja, porque ele é usado em todas as vendas dela.
- **Brinde** (`is_gift`, preço zero): o pedido avisa, porque na nota ele vai como bonificação, não como venda.
- **Unidade disputada:** venda sem estoque fica como pendência, e o que chegar atende primeiro a ela, antes de voltar ao anúncio.

Limite real: entre a venda e a leitura seguinte (2 a 5 min) outro marketplace ainda pode vender a mesma última unidade. A LOJEXA reserva entre as lojas dela, exceto na Shopee, que segundo a documentação só desconta no envio. O estoque de segurança reduz esse risco.

## Primeira conexão real
1. Na LOJEXA, em Canais → Chaves de API, crie a chave com `read:products`, `read:orders` e `write:stock`. Marque também `manage:mappings` para ligar anúncios sem abrir o painel da LOJEXA (a chave não pode ser editada depois: sem essa permissão, crie outra).
2. No ERP, em Marketplaces → Conexões, conecte a LOJEXA, escolha o depósito e ative. O envio de estoque começa **desligado**.
3. Confira em Pedidos dois ou três pedidos, incluindo um anúncio de pacote: a quantidade reservada deve bater. A documentação não diz se `quantity` vem em pacotes ou em unidades; o conector assume pacotes.
4. Associe os produtos e veja em Gestão de estoque quantos mudam e quantos vão a zero.
5. Ligue o envio. Para começar pequeno, deixe só um ou dois produtos associados.

## Testes
`apps/api/test/lojexa.e2e-spec.ts` (servidor simulado em `test/fixtures/lojexa-server.ts`) cobre vendas simultâneas do mesmo SKU, última unidade, pedido repetido, cancelamento, envio, devolução, canal fora do ar, limite de chamadas, venda no meio do envio, pacote, histórico, reconexão e isolamento entre empresas.

## NF-e das vendas da Shopee e do TikTok emitida pelo ERP

Tela **Marketplaces → Notas fiscais** (`/marketplaces/notas`). Lista as vendas pagas dos últimos 60 dias e o que falta em cada uma:

1. **Associar produtos** – anúncio sem SKU na LOJEXA é ligado ao produto só no ERP (`external_entity_mappings`, tipo `LISTING`, com `metadata.quantityFactor` = unidades por venda). Nada é gravado na LOJEXA. Todos os pedidos pendentes do mesmo anúncio são reprocessados.
2. **Importar compradores** – a API da LOJEXA mascara o comprador. Uma planilha `.xlsx`/`.csv` (o modelo já vem com os pedidos pendentes) traz nome, CPF/CNPJ e endereço. O ERP confere tudo antes de gravar, cria ou reaproveita o cliente pelo documento e troca o destinatário da venda (tipo `ORDER_BUYER`). Cadastro com endereço feito pela empresa não é reescrito; depois de enviada a nota, o comprador não muda mais.
3. **Dados para a nota** – CNPJ da plataforma e cadastro da loja nela (`tenant_settings`, chave `fiscal.marketplace`). Vão em `indIntermed = 1` e `infIntermed`. O ERP não traz esses CNPJs prontos: quem informa é a empresa, com a contabilidade. Sem eles a nota fica bloqueada, na emissão direta (`SEFAZ_INTERMEDIARY`) e no Focus NFe (`FOCUS_INTERMEDIARY`).
4. **Preparar** e **Transmitir** – usam a mesma emissão das outras notas. Se a LOJEXA já informou uma NF-e para o pedido, preparar e transmitir são recusados. Nota feita em outro sistema que a LOJEXA ainda não informou **não** é percebida pelo ERP.

Testado com LOJEXA e SEFAZ simuladas (`test/marketplace-invoicing.e2e-spec.ts`) e com o XSD da NF-e 4.00. A autorização real depende do certificado, das regras fiscais aprovadas e de um teste em homologação.
