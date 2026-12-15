'use client';

import { Download } from 'lucide-react';
import { useState } from 'react';
import { MaskedInput } from '@/components/fields';
import { Alert, Dialog, Skeleton, useUi } from '@/components/ui';
import { api } from '@/lib/api';
import { ProductPicker, useLive } from '../shared';

interface Result {
  committed: boolean;
  ready: { line: number; orderNumber: string; marketplace: string; name: string; warning: string | null }[];
  errors: { line: number; orderNumber: string | null; message: string }[];
}
const readBase64 = (file: File) => new Promise<string>((ok, fail) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1] ?? ''); r.onerror = () => fail(new Error('Não foi possível ler o arquivo.')); r.readAsDataURL(file); });

/** Planilha de compradores: confere primeiro, grava só depois da confirmação. */
export function BuyersDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const ui = useUi();
  const [file, setFile] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function send(fileBase64: string, dryRun: boolean) {
    setBusy(true); setError('');
    try {
      const r = await api<Result>('/marketplaces/invoicing/buyers', 'POST', { fileBase64, dryRun });
      setResult(r);
      if (!dryRun) { ui.toast.ok(`${r.ready.length} comprador(es) importado(s).`); onDone(); if (!r.errors.length) onClose(); }
    } catch (e) { setError((e as Error).message); setResult(null); }
    setBusy(false);
  }
  async function pick(f?: File) {
    if (!f) return;
    setResult(null); setFile('');
    if (f.size > 3.5 * 1024 * 1024) { setError('Arquivo muito grande: o limite é 3,5 MB.'); return; }
    try { const b = await readBase64(f); setFile(b); await send(b, true); } catch (e) { setError((e as Error).message); }
  }

  return (
    <Dialog wide title="Importar compradores" description="A LOJEXA não entrega o CPF nem o endereço do comprador. Envie uma planilha com esses dados e o ERP liga cada um ao seu pedido." onClose={onClose}>
      <div className="modal-body">
        <p style={{ marginTop: 0 }}><a className="btn sm" href="/api/marketplaces/invoicing/buyers/template"><Download aria-hidden />Baixar planilha com os pedidos que faltam</a></p>
        <label htmlFor="bf">Planilha preenchida (.xlsx ou .csv)</label>
        <input id="bf" type="file" accept=".xlsx,.csv" disabled={busy} onChange={(e) => void pick(e.target.files?.[0])} />
        <p className="muted" style={{ fontSize: '0.84rem' }}>Colunas obrigatórias: pedido, nome, CPF/CNPJ, CEP, endereço, cidade e UF. Nada é gravado antes de você confirmar.</p>
        {error && <Alert kind="error">{error}</Alert>}
        {busy && <Skeleton rows={3} />}
        {result && !busy && (
          <>
            <Alert kind={result.errors.length ? 'warn' : 'ok'}>{result.ready.length} {result.committed ? 'importado(s)' : 'pronto(s) para importar'}{result.errors.length > 0 && <>, {result.errors.length} com problema</>}.</Alert>
            {result.errors.length > 0 && <div className="table-wrap" style={{ maxHeight: 220, overflowY: 'auto' }}><table><thead><tr><th>Linha</th><th>Pedido</th><th>O que corrigir</th></tr></thead><tbody>{result.errors.map((e, i) => <tr key={i}><td>{e.line}</td><td className="mono">{e.orderNumber ?? '—'}</td><td>{e.message}</td></tr>)}</tbody></table></div>}
            {result.ready.length > 0 && <div className="table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}><table><thead><tr><th>Linha</th><th>Pedido</th><th>Comprador</th></tr></thead><tbody>{result.ready.map((r) => <tr key={r.line}><td>{r.line}</td><td className="mono">{r.orderNumber}<div className="muted" style={{ fontSize: '0.78rem' }}>{r.marketplace}</div></td><td>{r.name}{r.warning && <div style={{ fontSize: '0.8rem' }}><span className="badge warn">Atenção</span> {r.warning}</div>}</td></tr>)}</tbody></table></div>}
          </>
        )}
      </div>
      <div className="modal-foot">
        <button className="btn" onClick={onClose}>Fechar</button>
        {result && !result.committed && result.ready.length > 0 && <button className={`btn primary ${busy ? 'loading' : ''}`} disabled={busy} onClick={() => void send(file, false)}>Importar {result.ready.length}</button>}
      </div>
    </Dialog>
  );
}

interface FiscalData { paymentMethod: string; intermediaries: { marketplace: string; label: string; cnpj: string; sellerId: string }[] }
const PAYMENTS = [['OTHER', 'Outros (pago pela plataforma)'], ['PIX', 'PIX'], ['CREDIT', 'Cartão de crédito'], ['DEBIT', 'Cartão de débito'], ['BOLETO', 'Boleto']];

/** CNPJ da plataforma e cadastro da loja nela: exigidos pela SEFAZ em venda de marketplace. */
export function FiscalDataDialog({ canSave, onClose }: { canSave: boolean; onClose: () => void }) {
  const ui = useUi();
  const { data, error } = useLive<FiscalData>('/marketplaces/invoicing/config');
  const [busy, setBusy] = useState(false);
  async function save(form: HTMLFormElement) {
    const f = new FormData(form);
    setBusy(true);
    try {
      await api('/marketplaces/invoicing/config', 'PUT', { paymentMethod: f.get('pay'), intermediaries: data!.intermediaries.map(({ marketplace }) => ({ marketplace, cnpj: String(f.get(`cnpj-${marketplace}`) ?? ''), sellerId: String(f.get(`id-${marketplace}`) ?? '') })) });
      ui.toast.ok('Dados salvos. Eles entram nas próximas notas.'); onClose();
    } catch (e) { ui.toast.error((e as Error).message); setBusy(false); }
  }
  return (
    <Dialog wide title="Dados para a nota" description="A SEFAZ pede, em venda de marketplace, o CNPJ da plataforma e a identificação da sua loja nela. Confirme os dois com a contabilidade: eles saem em todas as notas." onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void save(e.currentTarget); }}>
        <div className="modal-body">
          {error && <Alert kind="error">{error}</Alert>}
          {!data && !error && <Skeleton rows={4} />}
          {data?.intermediaries.map((i) => (
            <fieldset key={i.marketplace} disabled={!canSave} style={{ border: 0, padding: 0, margin: '0 0 14px' }}>
              <legend><strong>{i.label}</strong></legend>
              <div className="grid cols-2">
                <div><label htmlFor={`cnpj-${i.marketplace}`}>CNPJ da plataforma</label><MaskedInput kind="cnpj" id={`cnpj-${i.marketplace}`} name={`cnpj-${i.marketplace}`} defaultValue={i.cnpj} /></div>
                <div><label htmlFor={`id-${i.marketplace}`}>Cadastro da sua loja na plataforma</label><input id={`id-${i.marketplace}`} name={`id-${i.marketplace}`} maxLength={60} defaultValue={i.sellerId} /></div>
              </div>
            </fieldset>
          ))}
          {data && <><label htmlFor="pay">Forma de pagamento na nota</label><select id="pay" name="pay" defaultValue={data.paymentMethod} disabled={!canSave}>{PAYMENTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></>}
          <p className="muted" style={{ fontSize: '0.84rem' }}>Esses dados aparecem no XML das notas de marketplace que você já emitiu, no grupo do intermediador.</p>
        </div>
        <div className="modal-foot"><button type="button" className="btn" onClick={onClose}>Fechar</button>{canSave && data && <button className={`btn primary ${busy ? 'loading' : ''}`} disabled={busy}>Salvar</button>}</div>
      </form>
    </Dialog>
  );
}

interface Detail { status: string; reason: string | null; items: { sku: string | null; title: string | null; quantity: number; externalItemId: string; product: { sku: string; name: string } | null }[] }

/** Diz ao ERP qual produto é cada anúncio do pedido e quantas unidades saem por venda. Vale para os próximos pedidos. */
export function ItemsDialog({ orderId, title, onClose, onDone }: { orderId: string; title: string; onClose: () => void; onDone: () => void }) {
  const ui = useUi();
  const { data, error, reload } = useLive<Detail>(`/marketplaces/orders/${orderId}`);
  const [factors, setFactors] = useState<Record<number, string>>({});
  const [picking, setPicking] = useState<number | null>(null);
  const factorOf = (n: number) => factors[n] ?? (data?.items[n].product ? '' : '1');
  const choose = (n: number) => {
    const f = Number(factorOf(n));
    if (!Number.isInteger(f) || f < 1 || f > 1000) ui.toast.error('Informe quantas unidades saem por venda: um número inteiro de 1 a 1000.'); else setPicking(n);
  };
  async function save(index: number, productId: string) {
    const changed = !!data?.items[index].product;
    setPicking(null);
    try {
      const r = await api<{ reprocessed: number; imported: number }>(`/marketplaces/invoicing/orders/${orderId}/map-item`, 'POST', { index, productId, quantityFactor: Number(factorOf(index)) });
      ui.toast.ok(r.imported ? `Produto associado. ${r.imported} venda(s) entraram no ERP.` : changed ? 'Associação trocada. Vale para os próximos pedidos; a venda que já existe não muda.' : 'Produto associado.');
      await reload(); onDone();
    } catch (e) { ui.toast.error((e as Error).message); }
  }
  if (picking !== null && data) {
    return <ProductPicker title="Qual é o produto?" description={data.items[picking].title ?? 'Item do anúncio'} onClose={() => setPicking(null)} onPick={(p) => void save(picking, p.id)} />;
  }
  return (
    <Dialog wide title={title} description="Escolha o produto do ERP de cada item. Se o anúncio é um pacote, informe quantas unidades saem por venda. A escolha fica guardada para os próximos pedidos." onClose={onClose}>
      <div className="modal-body">
        {error && <Alert kind="error">{error}</Alert>}
        {!data && !error && <Skeleton rows={3} />}
        {data?.reason && <Alert kind={data.status === 'NEEDS_ATTENTION' ? 'warn' : 'info'}>{data.reason}</Alert>}
        {data && <div className="table-wrap"><table>
          <thead><tr><th>Item do anúncio</th><th className="num">Qtd.</th><th>Unidades por venda</th><th>Produto do ERP</th></tr></thead>
          <tbody>{data.items.map((i, n) => (
            <tr key={n}>
              <td>{i.title ?? i.sku ?? '—'}</td><td className="num">{i.quantity}</td>
              <td>{i.product && !i.externalItemId.startsWith('anuncio:') ? '—' : <input type="number" min={1} max={1000} aria-label={`Unidades por venda do item ${n + 1}`} style={{ width: 90 }} value={factorOf(n)} onChange={(e) => setFactors((f) => ({ ...f, [n]: e.target.value }))} />}</td>
              <td>{i.product && <>{i.product.sku} — {i.product.name} </>}{(!i.product || i.externalItemId.startsWith('anuncio:')) && <button className={`btn sm ${i.product ? 'ghost' : ''}`} onClick={() => choose(n)}>{i.product ? 'Trocar' : 'Escolher produto'}</button>}</td>
            </tr>
          ))}</tbody>
        </table></div>}
      </div>
      <div className="modal-foot"><button className="btn" onClick={onClose}>Fechar</button></div>
    </Dialog>
  );
}
