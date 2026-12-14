import type { ExternalOrder } from '../integrations/connector';

/** Prefixo do cliente que reúne as vendas de uma loja de marketplace cujo comprador o canal não identifica (LOJEXA: comprador mascarado). */
export const SHARED_BUYER_PREFIX = 'store:';

/**
 * Por que o ERP não deve emitir a nota de uma venda que veio de marketplace, ou null quando pode.
 * - O hub já informou uma NF-e para o pedido: emitir outra duplicaria a nota da mesma venda.
 * - O cliente da venda é o cadastro compartilhado da loja (o canal não entrega CPF nem endereço): uma NF-e para ele sairia sem destinatário
 *   real, e preencher o CPF de um comprador nesse cadastro o levaria para as notas de todos os outros.
 */
export function marketplaceInvoiceBlock(p: { payload?: unknown; sharedBuyer: boolean; orderNumber?: string | null; marketplace?: string | null }): string | null {
  const invoice = (p.payload as ExternalOrder | undefined)?.details?.invoice;
  if (invoice?.key && invoice.status !== 'cancelled') {
    const who = invoice.source === 'lojexa' ? 'pela LOJEXA' : invoice.source === 'externa' ? 'por outro sistema (informada pela LOJEXA)' : 'fora do ERP';
    return `Este pedido já tem NF-e${invoice.number ? ` nº ${invoice.number}` : ''}${invoice.series ? ` série ${invoice.series}` : ''} emitida ${who} (chave ${invoice.key}). Não emita outra para a mesma venda.`;
  }
  if (p.sharedBuyer) {
    return `O comprador deste pedido${p.orderNumber ? ` (${p.orderNumber})` : ''} não é informado pelo canal: a venda está no cadastro geral da loja, sem CPF nem endereço. `
      + 'Emita a NF-e na LOJEXA (ela tem os dados do comprador); o número e a chave aparecem aqui na próxima leitura do pedido. '
      + 'Não preencha CPF ou endereço no cadastro geral da loja: ele é usado em todas as vendas dela.';
  }
  return null;
}

// ───────────── nota emitida fora do ERP (pelo hub) ─────────────

/** Marca, em `providerState.origin`, a NF-e que o ERP só registra: emitida e guardada por outro sistema. */
export interface ExternalOrigin { origin: string; source?: string | null; connectionId?: string; externalOrderId?: string; orderNumber?: string | null; hubStatus?: string | null }

export const externalOrigin = (providerState: unknown): ExternalOrigin | null => {
  const s = (providerState ?? {}) as Partial<ExternalOrigin>;
  return typeof s.origin === 'string' && s.origin ? (s as ExternalOrigin) : null;
};

export const externalLabel = (o: ExternalOrigin) => (o.origin === 'LOJEXA' ? 'pela LOJEXA' : `por ${o.origin}`);

/** Situação no ERP para a situação que o hub informa: autorizada, cancelada, ou nenhuma (ainda não autorizada / negada: não há nota a registrar). */
export function externalInvoiceStatus(status?: string | null): 'AUTHORIZED' | 'CANCELLED' | null {
  const s = (status ?? '').toLowerCase();
  if (/cancel/.test(s)) return 'CANCELLED';
  if (/(deneg|denied|reject|rejeit|recus|erro|error|fail|falh|pend|process|aguard|draft|rascunho|inutiliz)/.test(s)) return null;
  return 'AUTHORIZED';
}
