import { Prisma } from '@prisma/client';
import { RemoteStock } from './connector';

type Tx = Prisma.TransactionClient;

const LABEL: Record<string, string> = {
  SHOPEE: 'Shopee', TIKTOK_SHOP: 'TikTok Shop', MERCADO_LIVRE: 'Mercado Livre', MAGALU: 'Magalu', AMAZON: 'Amazon', SHEIN: 'Shein', TEMU: 'Temu', NUVEMSHOP: 'Nuvemshop', SHOPIFY: 'Shopify', LOJEXA: 'LOJEXA (venda própria)',
};
export const marketplaceLabel = (m: string) => LABEL[m] ?? m.split('_').map((w) => w.charAt(0) + w.slice(1).toLowerCase()).join(' ');

/** Vínculo entre um pedido de marketplace e o cliente real importado por planilha. */
export const ORDER_BUYER = 'ORDER_BUYER';
export const orderBuyerKey = (marketplace: string, orderNumber: string) => `${marketplace}:${orderNumber}`;

/** Unidades do produto em cada unidade vendida no anúncio (pacote com 3 = 3). Anúncio desconhecido conta 1. */
export async function lineFactor(tx: Tx, connectionId: string, marketplace: string, item: { listingId?: string | null; variationId?: string | null }): Promise<number> {
  if (!item.listingId) return 1;
  const links = await tx.channelItemLink.findMany({ where: { connectionId, marketplace, listingId: item.listingId }, select: { variationId: true, quantityFactor: true } });
  const variation = item.variationId || '0';
  return (links.find((l) => (l.variationId || '0') === variation) ?? (links.length === 1 ? links[0] : undefined))?.quantityFactor ?? 1;
}

/** Folga para o pedido aparecer no hub: ele publica mudanças com até 2 minutos de atraso. */
export const ORDER_GRACE_MS = 150_000;
const MAX_QTY = 1_000_000;

export interface RemoteState {
  available: number; onHand: number; reserved: number;
  /** Quando este saldo foi visto pela primeira vez. */
  since: string;
  /** Verdadeiro quando já se sabe que nenhuma venda desconhecida explica este saldo. */
  settled: boolean;
  stores?: { marketplace: string; storeId?: string; storeName?: string; pushEnabled?: boolean; push?: string }[];
}

/**
 * Decide o que fazer com o saldo de um SKU no hub. Baixar é sempre imediato (evita vender o que não existe). Aumentar só quando o saldo lá
 * não mudou por conta própria ou quando os pedidos posteriores à mudança já foram importados: uma queda inesperada quase sempre é uma
 * venda que o ERP ainda não conhece, e repor o número venderia a mesma peça duas vezes.
 */
export function planStock(p: { target: number; remote: RemoteStock; known: RemoteState | null; now: Date; ordersReadAt: Date | null }): { action: 'none' | 'set' | 'hold'; onHand: number; state: RemoteState } {
  const { remote, known } = p;
  const same = !!known && known.available === remote.available && known.onHand === remote.onHand && known.reserved === remote.reserved;
  const since = same ? known.since : p.now.toISOString();
  const settled = (same && known.settled) || (!!p.ordersReadAt && p.ordersReadAt.getTime() - ORDER_GRACE_MS >= new Date(since).getTime());
  const state: RemoteState = { available: remote.available, onHand: remote.onHand, reserved: remote.reserved, since, settled, stores: remote.stores };
  // O disponível lá desconta reservas, avarias e a segurança do próprio hub: o físico é ajustado para o disponível ficar igual ao do ERP.
  const onHand = Math.min(MAX_QTY, Math.max(0, p.target + remote.reserved + remote.otherHeld));
  if (remote.available === p.target || onHand === remote.onHand) return { action: 'none', onHand: remote.onHand, state };
  return { action: p.target > remote.available && !settled ? 'hold' : 'set', onHand, state };
}
