import { BadRequestException, HttpException, HttpStatus, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { unzipSync, strFromU8 } from 'fflate';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { AuditService } from '../audit/audit.service';
import { AuthContext, systemContext } from '../common/auth';
import { getConfig } from '../config/app.config';
import { CryptoService } from '../integrations/crypto.service';
import { isPrivateAddress } from '../integrations/image-download';
import { PrismaService } from '../prisma/prisma.service';
import { FiscalOutgoingService } from './fiscal-outgoing.service';
import { externalOrigin } from './marketplace-invoice';
import { MAX_XML_BYTES, parseNfe } from './nfe-xml';

const KEY = 'fiscal.xmlMailbox';
/** Mensagens lidas por varredura (as demais ficam para a próxima). */
const PER_RUN = 200;
/** Na primeira leitura, só o que chegou nos últimos dias: a caixa pode ter anos de e-mail. */
const FIRST_RUN_DAYS = 30;
/** XML que chegou antes de o pedido trazer a nota: tenta de novo por alguns dias. */
const RETRY_DAYS = 7;
const MAX_RETRY = 500;

export interface MailboxSettings {
  enabled: boolean; host: string; port: number; secure: boolean; user: string; folder: string; passwordEnc?: string;
  lastUid?: number; uidValidity?: string; lastRunAt?: string; lastError?: string | null;
  lastResult?: { messages: number; xmls: number; attached: number; waiting: number; ignored: number };
  retry?: { uid: number; key: string; at: string }[];
}

type Tx = Prisma.TransactionClient;

/** Extrai os XML de NF-e dos anexos de um e-mail: arquivo .xml solto ou dentro de .zip (como as exportações automáticas mandam). */
export function xmlsFromAttachments(atts: { filename?: string | null; contentType?: string; content: Buffer }[]): string[] {
  const out: string[] = [];
  const take = (name: string, bytes: Uint8Array) => {
    if (bytes.length === 0 || bytes.length > MAX_XML_BYTES) return;
    const text = strFromU8(bytes).replace(/^﻿/, '');
    if (/^\s*</.test(text) && /<(nfeProc|NFe)\b/.test(text)) out.push(text);
    else if (/\.xml$/i.test(name) && /<(nfeProc|NFe)\b/.test(text)) out.push(text);
  };
  for (const a of atts) {
    const name = a.filename ?? '';
    if (/\.zip$/i.test(name) || /zip/i.test(a.contentType ?? '')) {
      if (a.content.length > 50 * 1024 * 1024) continue;
      let files: Record<string, Uint8Array>;
      try {
        let total = 0;
        files = unzipSync(new Uint8Array(a.content), { filter: (f) => /\.xml$/i.test(f.name) && f.originalSize <= MAX_XML_BYTES && (total += f.originalSize) <= 200 * 1024 * 1024 });
      } catch { continue; }
      for (const [n, b] of Object.entries(files)) take(n, b);
    } else if (/\.xml$/i.test(name) || /xml/i.test(a.contentType ?? '')) {
      take(name, new Uint8Array(a.content));
    }
  }
  return out;
}

/**
 * Caixa de e-mail que recebe o XML das NF-e emitidas fora do ERP (ex.: a exportação automática da LOJEXA). O ERP lê a caixa por IMAP, sem
 * apagar nem marcar nada, e anexa cada XML à nota emitida pelo hub com a mesma chave. XML de nota que ainda não chegou pelo pedido é
 * tentado de novo por alguns dias; os demais (de outra empresa, de nota do próprio ERP, de compra) são ignorados.
 */
@Injectable()
export class XmlMailboxService {
  private readonly log = new Logger('XmlMailbox');
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly outgoing: FiscalOutgoingService,
  ) {}

  private async load(tx: Tx, tenantId: string): Promise<MailboxSettings | null> {
    const row = await tx.tenantSetting.findUnique({ where: { tenantId_key: { tenantId, key: KEY } } });
    return (row?.value as unknown as MailboxSettings) ?? null;
  }
  private async store(tx: Tx, tenantId: string, s: MailboxSettings) {
    const value = s as unknown as Prisma.InputJsonValue;
    await tx.tenantSetting.upsert({ where: { tenantId_key: { tenantId, key: KEY } }, create: { tenantId, key: KEY, value }, update: { value } });
  }
  private view(s: MailboxSettings | null) {
    if (!s) return { configured: false, enabled: false, host: '', port: 993, secure: true, user: '', folder: 'INBOX', hasPassword: false };
    const { passwordEnc, retry, uidValidity: _v, lastUid: _u, ...rest } = s;
    return { configured: true, ...rest, hasPassword: !!passwordEnc, waiting: retry?.length ?? 0 };
  }

  get(ctx: AuthContext) {
    return this.prisma.withContext(ctx, async (tx) => this.view(await this.load(tx, ctx.tenantId!)));
  }

  async save(ctx: AuthContext, dto: { enabled: boolean; host: string; port: number; secure: boolean; user: string; password?: string; folder?: string }) {
    const host = dto.host.trim().toLowerCase();
    if (!/^[a-z0-9.-]+$/.test(host) || isIP(host) && isPrivateAddress(host)) throw new BadRequestException('Servidor IMAP inválido (ex.: imap.gmail.com).');
    return this.prisma.withContext(ctx, async (tx) => {
      const prev = await this.load(tx, ctx.tenantId!);
      const sameBox = prev && prev.host === host && prev.user === dto.user.trim() && prev.folder === (dto.folder?.trim() || 'INBOX');
      const password = dto.password?.length ? dto.password : null;
      if (!password && !prev?.passwordEnc) throw new BadRequestException('Informe a senha da caixa de e-mail (senha de app, no Gmail/Outlook).');
      const next: MailboxSettings = {
        ...(sameBox ? prev : {}), enabled: dto.enabled, host, port: dto.port, secure: dto.secure, user: dto.user.trim(), folder: dto.folder?.trim() || 'INBOX',
        passwordEnc: password ? this.crypto.encrypt(ctx.tenantId!, 'mailbox:xml', { password }) : prev!.passwordEnc,
      };
      await this.store(tx, ctx.tenantId!, next);
      await this.audit.record(tx, ctx, { action: 'fiscal.xml_mailbox_saved', entity: 'tenant_setting', metadata: { host, user: next.user, folder: next.folder, enabled: next.enabled, passwordChanged: !!password } });
      return this.view(next);
    });
  }

  /** Conecta e abre a pasta, sem ler mensagens: confirma servidor, usuário, senha e pasta. */
  async test(ctx: AuthContext) {
    const s = await this.prisma.withContext(ctx, (tx) => this.load(tx, ctx.tenantId!));
    if (!s?.passwordEnc) throw new BadRequestException('Configure a caixa de e-mail primeiro.');
    const client = await this.connect(ctx.tenantId!, s);
    try {
      const box = await client.mailboxOpen(s.folder, { readOnly: true });
      return { ok: true, messages: box.exists, message: `Conectado. A pasta ${s.folder} tem ${box.exists} mensagens.` };
    } catch (e) {
      throw new HttpException({ message: `Conectou, mas não abriu a pasta "${s.folder}": ${(e as Error).message}`, code: 'MAILBOX' }, HttpStatus.BAD_GATEWAY);
    } finally { await client.logout().catch(() => undefined); }
  }

  /** Lê a caixa agora (o mesmo que a varredura automática faz a cada 10 minutos). */
  async runNow(ctx: AuthContext) {
    const r = await this.runTenant(ctx.tenantId!, true);
    if (!r) throw new BadRequestException('Configure e ative a caixa de e-mail primeiro.');
    return r;
  }

  private async connect(tenantId: string, s: MailboxSettings) {
    const { password } = this.crypto.decrypt<{ password: string }>(tenantId, 'mailbox:xml', s.passwordEnc!);
    // o servidor é o que o usuário digitou: só endereço público (nada de rede interna do servidor do ERP)
    const addrs = isIP(s.host) ? [{ address: s.host }] : await lookup(s.host, { all: true }).catch(() => []);
    if (!addrs.length) throw new HttpException({ message: `Servidor ${s.host} não encontrado.`, code: 'MAILBOX' }, HttpStatus.BAD_GATEWAY);
    if (addrs.some((a) => isPrivateAddress(a.address))) throw new BadRequestException('O servidor de e-mail precisa ter endereço público.');
    const client = new ImapFlow({
      host: addrs[0].address, port: s.port, secure: s.secure, servername: s.host, auth: { user: s.user, pass: password }, logger: false,
      connectionTimeout: 20_000, greetingTimeout: 15_000, socketTimeout: 120_000, tls: { servername: s.host },
    } as ConstructorParameters<typeof ImapFlow>[0]);
    try {
      await client.connect();
    } catch (e) {
      const auth = /auth|login|credential|invalid/i.test((e as Error).message) || (e as { authenticationFailed?: boolean }).authenticationFailed;
      throw new HttpException({ message: auth ? 'O servidor recusou usuário ou senha. No Gmail e no Outlook, use uma senha de app e ative o IMAP.' : `Não foi possível conectar em ${s.host}:${s.port}: ${(e as Error).message}`, code: 'MAILBOX' }, HttpStatus.BAD_GATEWAY);
    }
    return client;
  }

  /** Uma varredura da caixa de uma empresa. Devolve null quando não há caixa ativa. */
  async runTenant(tenantId: string, manual = false) {
    const s = await this.prisma.withContext({ tenantId }, (tx) => this.load(tx, tenantId));
    if (!s?.passwordEnc || (!s.enabled && !manual)) return null;
    const result = { messages: 0, xmls: 0, attached: 0, waiting: 0, ignored: 0 };
    let retry = (s.retry ?? []).filter((r) => Date.now() - new Date(r.at).getTime() < RETRY_DAYS * 86_400_000);
    let lastUid = s.lastUid ?? 0;
    let uidValidity = s.uidValidity;
    let lastError: string | null = null;
    try {
      const client = await this.connect(tenantId, s);
      try {
        const box = await client.mailboxOpen(s.folder, { readOnly: true });
        // a pasta foi recriada: os números antigos não valem mais
        if (uidValidity && String(box.uidValidity) !== uidValidity) { lastUid = 0; retry = []; }
        uidValidity = String(box.uidValidity);
        const fresh = lastUid > 0
          ? ((await client.search({ uid: `${lastUid + 1}:*` }, { uid: true })) || []).filter((u) => u > lastUid)
          : ((await client.search({ since: new Date(Date.now() - FIRST_RUN_DAYS * 86_400_000) }, { uid: true })) || []);
        const todo = [...new Set([...retry.map((r) => r.uid), ...fresh.sort((a, b) => a - b).slice(0, PER_RUN)])];
        const stillWaiting: typeof retry = [];
        for (const uid of todo) {
          const msg = await client.fetchOne(String(uid), { source: true }, { uid: true }).catch(() => null);
          if (msg && msg.source) {
            result.messages++;
            const mail = await simpleParser(msg.source).catch(() => null);
            for (const xml of xmlsFromAttachments(mail?.attachments ?? [])) {
              result.xmls++;
              const outcome = await this.attach(tenantId, xml);
              if (outcome.kind === 'attached') result.attached++;
              else if (outcome.kind === 'waiting') { result.waiting++; stillWaiting.push({ uid, key: outcome.key, at: retry.find((r) => r.uid === uid)?.at ?? new Date().toISOString() }); }
              else result.ignored++;
            }
          }
          if (uid > lastUid && fresh.includes(uid)) lastUid = uid;
        }
        retry = stillWaiting.slice(-MAX_RETRY);
      } finally { await client.logout().catch(() => undefined); }
    } catch (e) {
      lastError = (e instanceof HttpException ? (e.getResponse() as { message?: string }).message : undefined) ?? (e as Error).message;
      this.log.warn(`caixa de XML da empresa ${tenantId}: ${lastError}`);
    }
    await this.prisma.withContext({ tenantId }, async (tx) => {
      const now = await this.load(tx, tenantId);
      if (!now) return;
      await this.store(tx, tenantId, { ...now, lastUid, uidValidity, retry, lastRunAt: new Date().toISOString(), lastError, lastResult: lastError ? now.lastResult : result });
    });
    if (lastError && manual) throw new HttpException({ message: lastError, code: 'MAILBOX' }, HttpStatus.BAD_GATEWAY);
    return { ...result, message: `${result.messages} e-mails lidos, ${result.xmls} XML, ${result.attached} anexados${result.waiting ? `, ${result.waiting} aguardando a nota chegar pelo pedido` : ''}.` };
  }

  /** Anexa um XML à nota emitida fora do ERP com a mesma chave. */
  private async attach(tenantId: string, xml: string): Promise<{ kind: 'attached' | 'ignored' } | { kind: 'waiting'; key: string }> {
    let key: string;
    try { key = parseNfe(xml).accessKey; } catch { return { kind: 'ignored' }; }
    const doc = await this.prisma.withContext({ tenantId }, async (tx) => {
      const d = await tx.fiscalDocument.findUnique({ where: { tenantId_accessKey: { tenantId, accessKey: key } }, select: { id: true, direction: true, status: true, providerState: true } });
      if (!d) {
        // da própria empresa? então a nota ainda vai chegar pelo pedido
        const ours = (await tx.establishment.findMany({ where: { tenantId, cnpj: { not: null } }, select: { cnpj: true } })).some((e) => e.cnpj!.replace(/\D/g, '') === key.slice(6, 20));
        return ours ? 'waiting' as const : null;
      }
      if (d.direction !== 'EXIT' || !externalOrigin(d.providerState) || d.status !== 'AUTHORIZED') return null;
      if (await tx.fiscalXmlFile.findFirst({ where: { tenantId, documentId: d.id, kind: 'AUTHORIZED' }, select: { id: true } })) return null;
      return d;
    });
    if (doc === 'waiting') return { kind: 'waiting', key };
    if (!doc) return { kind: 'ignored' };
    try {
      await this.outgoing.attachXml(systemContext(tenantId), doc.id, xml);
      return { kind: 'attached' };
    } catch (e) {
      this.log.warn(`XML ${key} recusado: ${(e as Error).message}`);
      return { kind: 'ignored' };
    }
  }
}

/** Varredura a cada 10 minutos das caixas de XML ativas (desligada em testes e com WORKER_ENABLED=false). */
@Injectable()
export class XmlMailboxWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('XmlMailboxWorker');
  private timer?: NodeJS.Timeout; private running = false;
  constructor(private readonly prisma: PrismaService, private readonly svc: XmlMailboxService) {}
  onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test' || !getConfig().workerEnabled) return;
    this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(e)), 10 * 60_000);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const rows = await this.prisma.$queryRaw<{ tenant_id: string }[]>`SELECT tenant_id FROM list_xml_mailbox_tenants()`;
      for (const { tenant_id } of rows) await this.svc.runTenant(tenant_id).catch((e) => this.log.error(`tenant ${tenant_id}: ${(e as Error).message}`));
    } finally { this.running = false; }
  }
}
