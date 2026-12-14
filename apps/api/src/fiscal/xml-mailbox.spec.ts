import { zipSync, strToU8 } from 'fflate';

const fetched: string[] = [];
const searches: unknown[] = [];
let opened: { readOnly?: boolean } | undefined;
jest.mock('imapflow', () => ({
  ImapFlow: jest.fn().mockImplementation(() => ({
    connect: async () => undefined,
    logout: async () => undefined,
    mailboxOpen: async (_f: string, o: { readOnly?: boolean }) => { opened = o; return { exists: 3, uidValidity: 7n }; },
    search: async (q: unknown) => { searches.push(q); return [11, 12]; },
    fetchOne: async (uid: string) => { fetched.push(uid); return { source: Buffer.from(`mail-${uid}`) }; },
  })),
}));
jest.mock('mailparser', () => ({
  simpleParser: async (src: Buffer) => ({ attachments: src.toString() === 'mail-11' ? [{ filename: 'nota.xml', contentType: 'application/xml', content: Buffer.from(xmlA) }] : [{ filename: 'notas.zip', contentType: 'application/zip', content: Buffer.from(zipSync({ 'b.xml': strToU8(xmlB) })) }] }),
}));
jest.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '203.0.113.10' }] }));

const nfe = (key: string) => `<?xml version="1.0"?><nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00"><NFe><infNFe Id="NFe${key}"/></NFe></nfeProc>`;
const KEY_A = '35261011222333000181550020000015321000000016';
const KEY_B = '35261011222333000181550020000015331000000020';
const xmlA = nfe(KEY_A);
const xmlB = nfe(KEY_B);

jest.mock('./nfe-xml', () => ({ ...jest.requireActual('./nfe-xml'), parseNfe: (x: string) => ({ accessKey: /NFe(\d{44})/.exec(x)![1] }) }));

import { XmlMailboxService, xmlsFromAttachments } from './xml-mailbox.service';

describe('XML das notas por e-mail', () => {
  it('tira o XML de anexo .xml e de dentro de .zip, e ignora o resto', () => {
    const zip = Buffer.from(zipSync({ 'a.xml': strToU8(xmlA), 'leia.txt': strToU8('oi'), 'b.xml': strToU8(xmlB) }));
    const out = xmlsFromAttachments([
      { filename: 'notas.zip', contentType: 'application/zip', content: zip },
      { filename: 'nota.xml', contentType: 'text/xml', content: Buffer.from(`﻿${xmlA}`) },
      { filename: 'danfe.pdf', contentType: 'application/pdf', content: Buffer.from('%PDF') },
      { filename: 'outro.xml', contentType: 'text/xml', content: Buffer.from('<pedido/>') },
    ]);
    expect(out).toHaveLength(3);
    expect(xmlsFromAttachments([{ filename: 'quebrado.zip', contentType: 'application/zip', content: Buffer.from('nada') }])).toEqual([]);
  });

  it('lê a caixa só para leitura, anexa o XML da nota da LOJEXA e guarda para depois o XML cuja nota ainda não chegou', async () => {
    let settings: Record<string, unknown> = { enabled: true, host: 'imap.exemplo.com.br', port: 993, secure: true, user: 'xml@loja.com.br', folder: 'INBOX', passwordEnc: 'x', lastUid: 10, uidValidity: '7' };
    const docs: Record<string, { id: string; direction: string; status: string; providerState: unknown }> = { [KEY_A]: { id: 'docA', direction: 'EXIT', status: 'AUTHORIZED', providerState: { origin: 'LOJEXA' } } };
    const tx = {
      tenantSetting: {
        findUnique: async () => ({ value: settings }),
        upsert: async ({ update }: { update: { value: Record<string, unknown> } }) => { settings = update.value; },
      },
      fiscalDocument: { findUnique: async ({ where }: { where: { tenantId_accessKey: { accessKey: string } } }) => docs[where.tenantId_accessKey.accessKey] ?? null },
      fiscalXmlFile: { findFirst: async () => null },
      establishment: { findMany: async () => [{ cnpj: '11.222.333/0001-81' }] },
    };
    const prisma = { withContext: (_c: unknown, fn: (t: typeof tx) => unknown) => fn(tx) };
    const attachXml = jest.fn(async () => ({ attached: true }));
    const svc = new XmlMailboxService(prisma as never, { decrypt: () => ({ password: 'segredo' }) } as never, { record: async () => undefined } as never, { attachXml } as never);

    const r = await svc.runTenant('t');
    expect(opened).toEqual({ readOnly: true });
    expect(searches[0]).toEqual({ uid: '11:*' });
    expect(fetched).toEqual(['11', '12']);
    expect(attachXml).toHaveBeenCalledTimes(1);
    expect(attachXml.mock.calls[0]).toEqual([expect.objectContaining({ tenantId: 't' }), 'docA', xmlA]);
    expect(r).toMatchObject({ messages: 2, xmls: 2, attached: 1, waiting: 1 });
    expect(settings).toMatchObject({ lastUid: 12, lastError: null, retry: [{ uid: 12, key: KEY_B }] });
  });
});
