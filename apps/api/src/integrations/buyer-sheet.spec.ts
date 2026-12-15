import { toXlsx } from '../reports/export';
import { mapBuyers, readTable } from './buyer-sheet';

const HEAD = 'Pedido;Nome;CPF/CNPJ;CEP;Endereço;Número;Complemento;Bairro;Cidade;UF;Telefone;E-mail';
const csv = (...lines: string[]) => mapBuyers(readTable(new TextEncoder().encode([HEAD, ...lines].join('\r\n'))));
const good = (order: string, over = '529.982.247-25') => `${order};Ana Souza;${over};30110-000;Rua A;10;apto 2;Centro;Belo Horizonte;MG;(31) 99999-8888;ana@teste.com`;

describe('planilha de compradores de marketplace', () => {
  it('lê CSV e normaliza documento, CEP, telefone e complemento', () => {
    const r = csv(good('2512ABC'));
    expect(r.errors).toEqual([]);
    expect(r.rows).toEqual([{ line: 2, orderNumber: '2512ABC', name: 'Ana Souza', document: '52998224725', zipCode: '30110000', street: 'Rua A - apto 2', number: '10', district: 'Centro', city: 'Belo Horizonte', state: 'MG', phone: '31999998888', email: 'ana@teste.com' }]);
  });

  it('aceita CSV salvo pelo Excel em português (windows-1252) e cabeçalhos em inglês', () => {
    const bytes = Uint8Array.from([...'Pedido;Nome;CPF;CEP;Endereço;Cidade;Estado\r\nX1;João;52998224725;30110000;Rua B, 45, casa;São Paulo;São Paulo'].map((c) => c.charCodeAt(0)));
    expect(mapBuyers(readTable(bytes)).rows[0]).toMatchObject({ name: 'João', street: 'Rua B - casa', number: '45', city: 'São Paulo', state: 'SP' });
    const en = 'Order ID,Recipient,CPF Number,Zipcode,Street Name,House Name or Number,City,State\n580000000000000001,Ana,52998224725,30110000,Rua C,7,Belo Horizonte,Minas Gerais';
    expect(mapBuyers(readTable(new TextEncoder().encode(en))).rows[0]).toMatchObject({ orderNumber: '580000000000000001', number: '7', state: 'MG' });
  });

  it('lê XLSX, com número de pedido longo como texto e células vazias no meio', () => {
    const cols = HEAD.split(';').map((label) => ({ key: label, label }));
    const buf = toXlsx('Compradores', cols, [
      { Pedido: '580123456789012345', Nome: 'Zé & Cia', 'CPF/CNPJ': 1234567890, CEP: 1001000, Endereço: 'Praça da Sé', Cidade: 'São Paulo', UF: 'SP' },
      { Pedido: '580123456789012346' },
    ]);
    const r = mapBuyers(readTable(new Uint8Array(buf)));
    // zeros à esquerda que o Excel tira voltam (CPF 012.345.678-90, CEP 01001-000); a linha ainda não preenchida do modelo é ignorada
    expect(r.errors).toEqual([]);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ orderNumber: '580123456789012345', name: 'Zé & Cia', document: '01234567890', zipCode: '01001000', number: 'S/N', district: 'Não informado' });
  });

  it('recusa dado mascarado, documento inválido, pedido arredondado pelo Excel e comprador em conflito', () => {
    const r = csv(good('A1', '***.982.***-25'), good('A2', '111.111.111-11'), good('5,80123E+17'), good('A3'), good('A3'), good('A3', '04.252.011/0001-10'), 'A4;Ana;52998224725;;Rua A;1;;Centro;BH;MG;;');
    expect(r.rows.map((x) => x.orderNumber)).toEqual(['A3']);
    expect(r.errors.map((e) => [e.line, e.message])).toEqual([
      [2, expect.stringMatching(/escondido pelo marketplace \(CPF\/CNPJ\)/)], [3, 'CPF/CNPJ inválido'], [4, expect.stringMatching(/Excel arredondou/)], [7, expect.stringMatching(/outro comprador/)], [8, 'falta CEP'],
    ]);
  });

  it('explica coluna que falta, arquivo vazio, .xls antigo e zip que não é planilha', () => {
    const read = (s: string) => () => mapBuyers(readTable(new TextEncoder().encode(s)));
    expect(read('Pedido;Nome\n1;Ana')).toThrow(/Faltam colunas na planilha: CPF\/CNPJ, CEP, endereço, cidade, UF/);
    expect(read(HEAD)).toThrow(/vazia/);
    expect(() => readTable(Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0]))).toThrow(/\.xls antigo/);
    expect(() => readTable(Uint8Array.from([0x50, 0x4b, 1, 2, 3]))).toThrow(/Não foi possível abrir/);
  });
});
