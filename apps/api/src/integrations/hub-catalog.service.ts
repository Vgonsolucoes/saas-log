import { HttpException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { systemContext } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { ChannelCatalogService, SyncOutcome } from './channel-catalog.service';
import { ChannelProductsService } from './channel-products.service';
import { ConnectionConfig, ConnectionsService } from './connections.service';
import { OpResult, RETRYABLE } from './connector';
import { JobQueue } from './job-queue';

const PAGES_PER_JOB = 10;
const LINKS_PER_JOB = 200;
type Phase = 'products' | 'links' | 'match';
interface Progress { phase?: Phase; cursor?: string; startedAt?: string; after?: string }

const failed = (r: Extract<OpResult<unknown>, { ok: false }>): SyncOutcome => ({ ok: false, retryable: RETRYABLE.includes(r.code), message: `${r.code}: ${r.message}`, retryAfterMs: r.retryAfterMs });

/**
 * Leitura completa do catálogo do hub em segundo plano: conta e lojas → produtos → anúncios de cada loja → associação por SKU.
 * Anda em tarefas curtas encadeadas; parar no meio e repetir é seguro.
 */
@Injectable()
export class HubCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connections: ConnectionsService,
    private readonly products: ChannelProductsService,
    private readonly listings: ChannelCatalogService,
    private readonly queue: JobQueue,
  ) {}

  async scan(tenantId: string, connectionId: string, jobId: string, p: Progress): Promise<SyncOutcome> {
    const startedAt = p.startedAt ?? new Date().toISOString();
    let phase: Phase = p.phase ?? 'products';
    let cursor = p.cursor;
    const done = { products: 0, links: 0, matched: 0 };
    const next = (n: Progress) => this.prisma.withContext({ tenantId }, (tx) => this.queue.enqueue(tx, tenantId, { type: 'channel.scan', connectionId, idempotencyKey: `scan:${jobId}:next`, payload: { startedAt, ...n } }));

    if (!p.phase) {
      const info = await this.connections.call(tenantId, connectionId, 'validateConnection', (c, cc) => c.validateConnection(cc));
      if (!info.ok) return failed(info);
      if (info.data.hubInfo) await this.connections.patchConfig(tenantId, connectionId, { hubInfo: info.data.hubInfo });
    }

    let pages = 0;
    while (phase !== 'match') {
      if (pages >= PAGES_PER_JOB) { await next({ phase, cursor }); return { ok: true, result: { ...done, continues: true } }; }
      pages++;
      if (phase === 'products') {
        const r = await this.connections.call(tenantId, connectionId, 'fetchProducts', (c, cc) => c.fetchProducts(cc, { cursor }));
        if (!r.ok) return failed(r);
        await this.products.savePage(tenantId, connectionId, r.data.products);
        done.products += r.data.products.length;
        cursor = r.data.nextCursor;
        if (!cursor) {
          await this.prisma.withContext({ tenantId }, (tx) => tx.channelItem.updateMany({ where: { tenantId, connectionId, lastSeenAt: { lt: new Date(startedAt) } }, data: { channelStatus: 'removed' } }));
          phase = 'links';
        }
      } else {
        const r = await this.connections.call(tenantId, connectionId, 'fetchListingLinks', (c, cc) => c.fetchListingLinks!(cc, { cursor }));
        if (!r.ok) return failed(r);
        const seen = new Date();
        await this.prisma.withContext({ tenantId }, async (tx) => {
          for (const l of r.data.links) {
            const { externalId, ...rest } = l;
            const data = { ...rest, storeId: l.storeId ?? null, storeName: l.storeName ?? null, listingId: l.listingId ?? null, variationId: l.variationId ?? null, listingSku: l.listingSku ?? null, lastSeenAt: seen };
            await tx.channelItemLink.upsert({ where: { connectionId_externalId: { connectionId, externalId } }, create: { tenantId, connectionId, externalId, ...data }, update: data });
          }
        }, 60_000);
        done.links += r.data.links.length;
        cursor = r.data.nextCursor;
        if (!cursor) {
          await this.prisma.withContext({ tenantId }, (tx) => tx.channelItemLink.deleteMany({ where: { tenantId, connectionId, lastSeenAt: { lt: new Date(startedAt) } } }));
          phase = 'match';
        }
      }
    }

    const cfg = (await this.connections.configOf(tenantId, connectionId)) as ConnectionConfig;
    if (cfg.autoLinkSku !== false) {
      const m = await this.autoLink(tenantId, connectionId, p.after);
      done.matched = m.linked;
      if (m.after) { await next({ phase: 'match', after: m.after }); return { ok: true, result: { ...done, continues: true } }; }
    }
    await this.connections.patchConfig(tenantId, connectionId, { lastScanAt: new Date().toISOString() });
    // Com produtos e anúncios conhecidos, os pedidos já entram associados e com o fator certo.
    await this.prisma.withContext({ tenantId }, async (tx) => {
      if (cfg.orderImport !== false) await this.queue.enqueue(tx, tenantId, { type: 'connection.reconcile', connectionId, idempotencyKey: `reconcile:scan:${jobId}` });
      await this.queue.enqueue(tx, tenantId, { type: 'channel.sync', connectionId, idempotencyKey: `sync:scan:${jobId}` });
    });
    return { ok: true, result: done };
  }

  /**
   * Associa SKU idêntico (sem diferença de maiúsculas) quando há UM produto possível de cada lado. Nome nunca conta; coincidência só de
   * código de barras, SKU repetido ou produto já associado ficam para o usuário confirmar.
   */
  async autoLink(tenantId: string, connectionId: string, after?: string): Promise<{ linked: number; after?: string }> {
    const ctx = systemContext(tenantId);
    const rows = await this.prisma.withContext({ tenantId }, (tx) => tx.$queryRaw<{ id: string; external_id: string; title: string | null; product_id: string | null }[]>`
      SELECT i.id, i.external_id, i.title, CASE WHEN m.n = 1 AND same.n = 1 AND NOT EXISTS (
          SELECT 1 FROM channel_listings l WHERE l.connection_id = i.connection_id AND l.product_id = m.product_id AND l.external_item_id IS NOT NULL
        ) THEN m.product_id END AS product_id
      FROM channel_items i
      CROSS JOIN LATERAL (SELECT count(*) AS n, (array_agg(p.id) FILTER (WHERE p.active AND p.kind = 'PHYSICAL'))[1] AS product_id FROM products p WHERE p.tenant_id = i.tenant_id AND lower(trim(p.sku)) = lower(trim(i.sku))) m
      CROSS JOIN LATERAL (SELECT count(*) AS n FROM channel_items o WHERE o.connection_id = i.connection_id AND lower(trim(o.sku)) = lower(trim(i.sku)) AND o.channel_status IS DISTINCT FROM 'removed') same
      WHERE i.tenant_id = ${tenantId}::uuid AND i.connection_id = ${connectionId}::uuid AND i.status = 'NEW' AND i.sku IS NOT NULL AND i.channel_status IS DISTINCT FROM 'removed'
        AND i.id > ${after ?? '00000000-0000-0000-0000-000000000000'}::uuid
      ORDER BY i.id LIMIT ${LINKS_PER_JOB}`);
    let linked = 0;
    for (const r of rows) {
      if (!r.product_id) continue;
      try {
        await this.listings.upsertListing(ctx, connectionId, { productId: r.product_id, externalItemId: r.external_id, title: r.title ?? undefined });
      } catch (e) {
        if (e instanceof HttpException) continue; // mudou entre a leitura e a gravação (ex.: produto inativado): fica para confirmar
        throw e;
      }
      await this.prisma.withContext({ tenantId }, (tx) => tx.channelItem.update({ where: { id: r.id }, data: { status: 'LINKED', productId: r.product_id, matchedBy: 'SKU' } satisfies Prisma.ChannelItemUncheckedUpdateInput }));
      linked++;
    }
    return { linked, after: rows.length === LINKS_PER_JOB ? rows[rows.length - 1].id : undefined };
  }
}
