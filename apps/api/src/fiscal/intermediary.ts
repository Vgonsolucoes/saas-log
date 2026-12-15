import { Prisma } from '@prisma/client';
import { isValidCnpj, onlyDigits } from '../common/cnpj';
import type { OutgoingDocument } from './fiscal-provider';

/**
 * Intermediador da venda (Shopee, TikTok Shop…) que a NF-e exige em venda de marketplace (grupo infIntermed): o CNPJ da plataforma e o cadastro do
 * vendedor nela. É informado pela empresa — o ERP não traz CNPJ de plataforma pronto, porque um número errado sairia em todas as notas.
 */
export interface Intermediary { cnpj: string; sellerId: string }
export interface MarketplaceFiscalConfig { paymentMethod: string; intermediaries: Record<string, Intermediary> }

export const MARKETPLACE_FISCAL_KEY = 'fiscal.marketplace';
export const DEFAULT_MARKETPLACE_PAYMENT = 'OTHER';

export function parseMarketplaceFiscal(value: unknown): MarketplaceFiscalConfig {
  const v = (value ?? {}) as Partial<MarketplaceFiscalConfig>;
  const intermediaries: Record<string, Intermediary> = {};
  for (const [k, i] of Object.entries(v.intermediaries ?? {})) {
    if (i && isValidCnpj(i.cnpj ?? '') && (i.sellerId ?? '').trim().length >= 2) intermediaries[k] = { cnpj: onlyDigits(i.cnpj), sellerId: i.sellerId.trim().slice(0, 60) };
  }
  return { paymentMethod: typeof v.paymentMethod === 'string' ? v.paymentMethod : DEFAULT_MARKETPLACE_PAYMENT, intermediaries };
}

export async function marketplaceFiscal(tx: Prisma.TransactionClient, tenantId: string): Promise<MarketplaceFiscalConfig> {
  return parseMarketplaceFiscal((await tx.tenantSetting.findUnique({ where: { tenantId_key: { tenantId, key: MARKETPLACE_FISCAL_KEY } } }))?.value);
}

export const needsIntermediary = (doc: OutgoingDocument) => doc.marketplace && !doc.returnOf?.length && !doc.intermediary;
export const MARKETPLACE_ISSUE = 'Venda de marketplace exige CNPJ do intermediador e identificação do cadastro do vendedor na plataforma. Informe os dois em Marketplaces → Notas fiscais → Dados para a nota e confira a nota de novo.';
