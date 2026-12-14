import { Prisma } from '@prisma/client';
import { onlyDigits } from '../common/cnpj';
import type { ExternalInvoice } from '../integrations/connector';
import { isValidChave, parseChave } from './chave';
import { externalInvoiceStatus, externalOrigin, ExternalOrigin } from './marketplace-invoice';

type Tx = Prisma.TransactionClient;

export type ExternalInvoiceOutcome = 'created' | 'updated' | 'unchanged' | 'skipped';

/**
 * Registra no ERP, como emitida, a NF-e que o hub emitiu para uma venda importada: número, série, chave e data, ligada ao pedido de venda.
 * O ERP não transmite, não cancela nem corrige essa nota (é do hub); só acompanha a situação informada e guarda o XML quando anexado.
 * Só nota de um estabelecimento da empresa (CNPJ da chave) entra; nota de outra empresa, chave inválida ou de outro pedido é ignorada.
 */
export async function syncExternalInvoice(tx: Tx, p: {
  tenantId: string; salesOrderId: string; invoice?: ExternalInvoice | null; origin: Omit<ExternalOrigin, 'source' | 'hubStatus'>; total?: number | null;
}): Promise<ExternalInvoiceOutcome> {
  const inv = p.invoice;
  const key = inv?.key?.replace(/\D/g, '');
  if (!inv || !key || !isValidChave(key)) return 'skipped';
  const status = externalInvoiceStatus(inv.status);
  const parts = parseChave(key)!;
  const existing = await tx.fiscalDocument.findUnique({ where: { tenantId_accessKey: { tenantId: p.tenantId, accessKey: key } } });
  if (existing) {
    const own = externalOrigin(existing.providerState);
    // nota do próprio ERP, de entrada ou de outro pedido: não é esta
    if (!own || existing.direction !== 'EXIT' || existing.salesOrderId !== p.salesOrderId) return 'skipped';
    const next = status === 'CANCELLED' ? 'CANCELLED' : existing.status;
    if (next === existing.status && own.hubStatus === (inv.status ?? null)) return 'unchanged';
    await tx.fiscalDocument.update({ where: { id: existing.id }, data: { status: next, providerState: { ...own, hubStatus: inv.status ?? null } as unknown as Prisma.InputJsonValue } });
    return 'updated';
  }
  if (!status) return 'skipped';
  const est = (await tx.establishment.findMany({ where: { tenantId: p.tenantId, cnpj: { not: null } }, select: { id: true, cnpj: true, name: true } }))
    .find((e) => onlyDigits(e.cnpj!) === parts.cnpj);
  if (!est) return 'skipped';
  const issuedAt = inv.issuedAt ? new Date(inv.issuedAt) : null;
  const origin: ExternalOrigin = { ...p.origin, source: inv.source ?? null, hubStatus: inv.status ?? null };
  await tx.fiscalDocument.create({
    data: {
      tenantId: p.tenantId, direction: 'EXIT', model: parts.model, status, accessKey: key, series: parts.series, number: parts.number,
      // a LOJEXA só emite em produção (chave lj_live_)
      environment: 'PRODUCAO', issuedAt: issuedAt && !Number.isNaN(issuedAt.getTime()) ? issuedAt : null, establishmentId: est.id,
      emitterDoc: parts.cnpj, emitterName: est.name, emitterUf: parts.uf, totalInvoice: p.total != null && Number.isFinite(p.total) ? p.total.toFixed(2) : null,
      salesOrderId: p.salesOrderId, purpose: 'NORMAL', authenticity: 'UNVERIFIED', providerState: origin as unknown as Prisma.InputJsonValue,
    },
  });
  return 'created';
}
