// Testes: assinatura digital — funções puras (sem banco)
process.env.AUDIT_DB = 'false';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'segredo-de-teste-interno';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const forge = require('node-forge');
const { PDFDocument, degrees } = require('pdf-lib');

const C = require('../services/assinatura/cripto');
const G = require('../services/assinatura/geometria');
const K = require('../services/assinatura/carimbo');
const S = require('../services/assinatura/selo');
const M = require('../services/assinatura/modelo');

async function pdfVazio(paginas = 1, rotacao = 0) {
  const d = await PDFDocument.create();
  for (let i = 0; i < paginas; i++) {
    const p = d.addPage([595.28, 841.89]);
    if (rotacao) p.setRotation(degrees(rotacao));
  }
  return Buffer.from(await d.save());
}

describe('assinatura: senhas, códigos e máscaras', () => {
  test('senha de 8 caracteres só do alfabeto sem ambíguos', () => {
    for (let i = 0; i < 50; i++) {
      const s = C.gerarSenha();
      assert.strictEqual(s.length, 8);
      assert.match(s, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
    }
  });
  test('código de e-mail tem 6 dígitos', () => {
    for (let i = 0; i < 50; i++) assert.match(C.gerarCodigoEmail(), /^\d{6}$/);
  });
  test('código de verificação: 16 hex maiúsculos e diferentes a cada chamada', () => {
    const a = C.gerarCodigoVerificacao(1, 2, '1.2.3.4');
    const b = C.gerarCodigoVerificacao(1, 2, '1.2.3.4');
    assert.match(a, /^[0-9A-F]{16}$/);
    assert.notStrictEqual(a, b);
  });
  test('tokens de link', () => {
    assert.match(C.tokenAcessoExterno(), /^[A-Za-z0-9_-]{32}$/);
    assert.match(C.tokenAberto(), /^[0-9a-f]{48}$/);
  });
  test('CPF: validação, máscara e formatação', () => {
    assert.strictEqual(C.cpfValido('529.982.247-25'), true);
    assert.strictEqual(C.cpfValido('52998224724'), false);
    assert.strictEqual(C.cpfValido('111.111.111-11'), false);
    assert.strictEqual(C.cpfValido('123'), false);
    assert.strictEqual(C.mascararCpf('529.982.247-25'), '***.982.247-**');
    assert.strictEqual(C.mascararCpf('123'), '');
    assert.strictEqual(C.formatarCpf('52998224725'), '529.982.247-25');
  });
  test('e-mail: validação e máscara', () => {
    assert.strictEqual(C.emailValido('fulano@dominio.com'), true);
    assert.strictEqual(C.emailValido('fulano@dominio'), false);
    assert.strictEqual(C.mascararEmail('fulano@dominio.com'), 'f***o@dominio.com');
    assert.strictEqual(C.mascararEmail('ab@x.com'), 'a***@x.com');
  });
  test('normalização do código digitado', () => {
    assert.strictEqual(C.normalizarCodigo(' 9f3a1c0b7d2e4a51 '), '9F3A1C0B7D2E4A51');
    assert.strictEqual(C.normalizarCodigo('xyz'), null);
    assert.strictEqual(C.normalizarCodigo('ABC'), null);
  });
});

describe('assinatura: cifra e tokens públicos', () => {
  test('AES-GCM ida e volta; adulteração é recusada', () => {
    const chave = C.chaveCifra('chave-teste');
    const c = C.cifrar('senha do pfx', chave);
    assert.strictEqual(C.decifrar(c, chave), 'senha do pfx');
    const adulterado = c.slice(0, -2) + (c.endsWith('00') ? '11' : '00');
    assert.throws(() => C.decifrar(adulterado, chave));
    assert.throws(() => C.decifrar(c, C.chaveCifra('outra')));
  });
  test('JWT público usa segredo próprio e não verifica com o segredo interno', () => {
    const t = C.emitirTokenPublico({ type: 'externo', acessoId: 1, pdfId: 2, externoId: 3 });
    assert.strictEqual(C.verificarTokenPublico(t).acessoId, 1);
    assert.throws(() => jwt.verify(t, process.env.JWT_SECRET));
    // Token interno não serve no portal público
    const interno = jwt.sign({ type: 'externo', userId: 1 }, process.env.JWT_SECRET);
    assert.strictEqual(C.verificarTokenPublico(interno), null);
    assert.throws(() => C.emitirTokenPublico({ type: 'admin' }));
  });
  test('estados do desafio por e-mail', () => {
    const agora = new Date('2026-12-27T12:00:00Z');
    const futuro = new Date(agora.getTime() + 60000);
    assert.strictEqual(C.estadoDesafio(null, agora), 'inexistente');
    assert.strictEqual(C.estadoDesafio({ usado_em: agora, expira_em: futuro }, agora), 'usado');
    assert.strictEqual(C.estadoDesafio({ tentativas: 5, expira_em: futuro }, agora), 'bloqueado');
    assert.strictEqual(C.estadoDesafio({ tentativas: 0, expira_em: agora }, agora), 'expirado');
    assert.strictEqual(C.estadoDesafio({ tentativas: 4, expira_em: futuro }, agora), 'ok');
  });
  test('IP da trilha vem de req.ip (não do header cru)', () => {
    const req = { ip: '::ffff:200.1.2.3', headers: { 'x-forwarded-for': '8.8.8.8' } };
    assert.strictEqual(C.ipDaRequisicao(req), '200.1.2.3');
    assert.strictEqual(C.userAgentDe({ headers: { 'user-agent': 'x'.repeat(900) } }).length, 500);
  });
});

describe('assinatura: posição dos campos', () => {
  const pagina = (rot) => ({ getSize: () => ({ width: 600, height: 800 }), getRotation: () => ({ angle: rot }) });
  const campo = { normX: 0.1, normY: 0.2, normW: 0.3, normH: 0.1 };
  const perto = (a, b) => Object.keys(b).forEach(k => assert.ok(Math.abs(a[k] - b[k]) < 1e-9, `${k}: ${a[k]} ≠ ${b[k]}`));

  test('rectParaPagina nas 4 rotações', () => {
    perto(G.rectParaPagina(pagina(0), campo), { x: 60, y: 560, w: 180, h: 80, rot: 0 });
    perto(G.rectParaPagina(pagina(90), campo), { x: 120, y: 80, w: 60, h: 240, rot: 90 });
    perto(G.rectParaPagina(pagina(180), campo), { x: 360, y: 160, w: 180, h: 80, rot: 180 });
    perto(G.rectParaPagina(pagina(270), campo), { x: 420, y: 480, w: 60, h: 240, rot: 270 });
    perto(G.rectParaPagina(pagina(-90), campo), { rot: 270 });
  });
  test('normalizarCampo limita tamanho e posição e recusa página inválida', () => {
    const c = G.normalizarCampo({ page: 2, normX: 0.99, normY: -1, normW: 0.75, normH: 0.001 }, 3);
    assert.deepStrictEqual(c, { pagina: 2, normX: 0.25, normY: 0, normW: 0.75, normH: 0.03 });
    assert.strictEqual(G.normalizarCampo({ pagina: 1, normX: 0, normY: 0, normW: 1.5, normH: 0.1 }, 1).normW, 0.98);
    assert.strictEqual(G.normalizarCampo({ pagina: 4, normX: 0, normY: 0, normW: 0.1, normH: 0.1 }, 3), null);
    assert.strictEqual(G.normalizarCampo({ pagina: 1, normX: 'a', normY: 0, normW: 0.1, normH: 0.1 }, 3), null);
  });
  test('campo padrão do link em aberto vai na última página', () => {
    assert.deepStrictEqual(G.campoPadrao(4), { pagina: 4, normX: 0.10, normY: 0.80, normW: 0.353, normH: 0.084 });
  });
});

describe('assinatura: carimbo', () => {
  const assinado = {
    status: 'assinado', pagina: 1, norm_x: 0.1, norm_y: 0.7, norm_w: 0.4, norm_h: 0.12,
    assinado_por_nome: 'Maria José da Silva', assinado_por_cargo: 'Diretora Técnica',
    assinado_por_cpf: '52998224725', data_hora: new Date('2026-12-27T17:03:11Z'),
    codigo_verificacao: '9F3A1C0B7D2E4A51', ip: '::ffff:200.1.2.3', cidade: 'Goiânia', uf: 'GO', pais: 'BR',
  };

  test('linhas na ordem, CPF mascarado, hora de Brasília, sem linhas vazias', () => {
    const l = K.linhasCarimbo({ ...assinado, assinado_por_cargo: '' }, 'https://x/verificar-assinatura/9F3A1C0B7D2E4A51');
    assert.deepStrictEqual(l.map(x => x.texto), [
      'Maria José da Silva',
      'CPF: ***.982.247-**',
      'Data/Hora: 27/12/2026 14:03:11',
      'IP: 200.1.2.3 · Goiânia/GO',
      'Código de verificação: 9F3A1C0B7D2E4A51',
      'Assinatura eletrônica simples – Lei 14.063/2020, art. 4º, I',
    ]);
    assert.strictEqual(l[0].estilo, 'negrito');
    // o código é o link da verificação (não há mais a linha "Verifique em")
    assert.strictEqual(l[4].estilo, 'codigo');
    assert.strictEqual(l[4].url, 'https://x/verificar-assinatura/9F3A1C0B7D2E4A51');
    assert.strictEqual(l[5].estilo, 'cinza');
  });
  test('texto fora do WinAnsi vira "?"', () => {
    assert.strictEqual(K.paraWinAnsi('Ação 😀 ✍ – ok'), 'Ação ? ? – ok');
  });
  test('fonte autoajustável fica entre 4 e 9 pt', () => {
    const linhas = [{ texto: 'a' }, { texto: 'b' }];
    assert.strictEqual(K.tamanhoFonte(linhas, 1000), 7.5);
    assert.strictEqual(K.tamanhoFonte(linhas, 1), 4);
    // linha larga demais diminui sozinha; as outras ficam no tamanho base
    assert.ok(Math.abs(K.tamanhoLinha(7.5, 60, 10) - 6) < 1e-9);
    assert.strictEqual(K.tamanhoLinha(7.5, 1000, 10), 7.5);
    assert.strictEqual(K.tamanhoLinha(7.5, 1, 10), 4);
  });
  test('carimbarPdf desenha os assinados e põe o link de verificação', async () => {
    for (const rot of [0, 90, 180, 270]) {
      const original = await pdfVazio(2, rot);
      const campos = [assinado, { ...assinado, pagina: 2, status: 'pendente', codigo_verificacao: null }];
      const saida = await K.carimbarPdf(original, campos, c => `https://nexus/verificar-assinatura/${c}`);
      const doc = await PDFDocument.load(saida);
      const annots = doc.getPage(0).node.Annots();
      assert.ok(annots && annots.size() === 1, `rotação ${rot}: 1 link na página 1`);
      assert.ok(!doc.getPage(1).node.Annots(), 'campo pendente não é carimbado');
      assert.ok(saida.toString('latin1').includes('https://nexus/verificar-assinatura/9F3A1C0B7D2E4A51'));
    }
  });
  test('lerPdf conta páginas e recusa arquivo inválido', async () => {
    assert.strictEqual((await K.lerPdf(await pdfVazio(3))).paginas, 3);
    await assert.rejects(K.lerPdf(Buffer.from('não é pdf')), /não é um PDF válido/);
  });
  test('PDF protegido só por permissões é aceito e guardado sem criptografia', async () => {
    const { PDFDocument: PD } = require('@cantoo/pdf-lib');
    const d = await PD.load(await pdfVazio(2));
    d.encrypt({ ownerPassword: 'dono', userPassword: '', algorithm: 'RC4-128', allowWeakCryptography: true, permissions: { modifying: false } });
    const protegido = Buffer.from(await d.save());
    await assert.rejects(PDFDocument.load(protegido), /encrypt/i);
    const r = await K.lerPdf(protegido);
    assert.strictEqual(r.paginas, 2);
    assert.ok(!/\/Encrypt\s/.test(r.bytes.toString('latin1')));
    assert.strictEqual((await PDFDocument.load(r.bytes)).getPageCount(), 2);
  });
  test('PDF com senha de abertura é recusado', async () => {
    const { PDFDocument: PD } = require('@cantoo/pdf-lib');
    const d = await PD.load(await pdfVazio(1));
    d.encrypt({ ownerPassword: 'dono', userPassword: 'abrir' });
    await assert.rejects(K.lerPdf(Buffer.from(await d.save())), /pede senha para abrir/);
  });
});

// Cadeia de teste gerada em memória: raiz → folha e-CNPJ (ou e-CPF)
function certificado({ sujeito, emissor, chavePub, chaveAssina, ca, oid, de, ate, serial }) {
  const cert = forge.pki.createCertificate();
  cert.publicKey = chavePub;
  cert.serialNumber = serial;
  cert.validity.notBefore = de;
  cert.validity.notAfter = ate;
  cert.setSubject(sujeito);
  cert.setIssuer(emissor);
  const ext = [{ name: 'basicConstraints', cA: ca, critical: true }];
  if (oid) ext.push({ id: oid, value: forge.asn1.toDer(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, 'x')).getBytes() });
  cert.setExtensions(ext);
  cert.sign(chaveAssina, forge.md.sha256.create());
  return cert;
}

function parDeChaves() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    priv: forge.pki.privateKeyFromPem(privateKey.export({ type: 'pkcs1', format: 'pem' })),
    pub: forge.pki.publicKeyFromPem(publicKey.export({ type: 'spki', format: 'pem' })),
  };
}

function montarCadeia({ oidFolha = '2.16.76.1.3.3', venceEmDias = 365, emissorIcp = false } = {}) {
  const raizK = parDeChaves();
  const folhaK = parDeChaves();
  const agora = Date.now();
  const raizDn = [{ name: 'commonName', value: 'AC Raiz Teste' }, { name: 'organizationName', value: emissorIcp ? 'ICP-Brasil' : 'Teste' }];
  const raiz = certificado({
    sujeito: raizDn, emissor: raizDn, chavePub: raizK.pub, chaveAssina: raizK.priv, ca: true,
    de: new Date(agora - 86400000), ate: new Date(agora + 3650 * 86400000), serial: '01',
  });
  const folha = certificado({
    sujeito: [{ name: 'commonName', value: 'HOSPITAL TESTE LTDA:12345678000199' }], emissor: raizDn,
    chavePub: folhaK.pub, chaveAssina: raizK.priv, ca: false, oid: oidFolha,
    de: new Date(agora - 86400000), ate: new Date(agora + venceEmDias * 86400000), serial: '02',
  });
  const p12 = forge.pkcs12.toPkcs12Asn1(folhaK.priv, [folha, raiz], 'senha123', { algorithm: '3des' });
  return {
    pfx: Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary'),
    raizX509: new crypto.X509Certificate(forge.pki.certificateToPem(raiz)),
  };
}

describe('assinatura: selo e-CNPJ', () => {
  const ok = montarCadeia();

  test('e-CNPJ com cadeia até a raiz é aceito', () => {
    const v = S.validarPfx(ok.pfx, 'senha123', { raizes: [ok.raizX509] });
    assert.deepStrictEqual(v.erros, []);
    assert.strictEqual(v.ok, true);
    assert.match(v.sujeito, /HOSPITAL TESTE/);
  });
  test('senha errada', () => {
    assert.throws(() => S.validarPfx(ok.pfx, 'errada', { raizes: [ok.raizX509] }), /Senha do certificado incorreta/);
  });
  test('raiz desconhecida é erro; sem raízes instaladas é aviso', () => {
    const outra = montarCadeia();
    const v = S.validarPfx(ok.pfx, 'senha123', { raizes: [outra.raizX509] });
    assert.ok(v.erros.some(e => /AC Raiz ICP-Brasil/.test(e)));
    const semRaizes = S.validarPfx(ok.pfx, 'senha123', { raizes: [] });
    assert.strictEqual(semRaizes.ok, true);
    assert.ok(semRaizes.avisos.some(a => /não estão instaladas/.test(a)));
  });
  test('emissor ICP-Brasil sem intermediárias é aviso', () => {
    const c = montarCadeia({ emissorIcp: true });
    const outra = montarCadeia();
    const v = S.validarPfx(c.pfx, 'senha123', { raizes: [outra.raizX509] });
    assert.strictEqual(v.ok, true);
    assert.ok(v.avisos.some(a => /intermediárias/.test(a)));
  });
  test('e-CPF recebe mensagem específica', () => {
    const c = montarCadeia({ oidFolha: '2.16.76.1.3.1' });
    const v = S.validarPfx(c.pfx, 'senha123', { raizes: [c.raizX509] });
    assert.strictEqual(v.ok, false);
    assert.ok(v.erros.some(e => /e-CPF/.test(e)));
  });
  test('vencimento em menos de 30 dias é aviso', () => {
    const c = montarCadeia({ venceEmDias: 10 });
    const v = S.validarPfx(c.pfx, 'senha123', { raizes: [c.raizX509] });
    assert.strictEqual(v.ok, true);
    assert.ok(v.avisos.some(a => /vence em/.test(a)));
  });
  test('vencido é erro', () => {
    const c = montarCadeia();
    const v = S.validarPfx(c.pfx, 'senha123', { raizes: [c.raizX509], agora: new Date(Date.now() + 400 * 86400000) });
    assert.ok(v.erros.some(e => /venceu/.test(e)));
  });
  test('selarPdf embute uma assinatura PAdES de 32 KB', async () => {
    const pdf = await pdfVazio(1);
    const selado = await S.selarPdf(pdf, { pfx: ok.pfx, senha: 'senha123', nome: 'HOSPITAL TESTE' });
    const txt = selado.toString('latin1');
    assert.match(txt, /\/ByteRange\s*\[/);
    assert.match(txt, /\/SubFilter\s*\/adbe\.pkcs7\.detached|\/SubFilter\s*\/ETSI\.CAdES\.detached/);
    const contents = txt.match(/\/Contents\s*<([0-9a-fA-F]+)>/);
    // signatureLength do signpdf conta caracteres hex do /Contents
    assert.ok(contents && contents[1].length === S.TAMANHO_ASSINATURA);
    await PDFDocument.load(selado); // continua um PDF válido
  });
});

describe('assinatura: marcadores do modelo', () => {
  test('lê todos os formatos de marcador, inclusive os antigos', () => {
    const html = '<p>{{ASSINATURA:GRUPO:Diretoria &amp; Cia}}</p>{{ASSINATURA:USUARIO:Ana}}'
      + '{{ASSINATURA:EXTERNO:João}}{{ASSINATURA:EXTERNO_VAR:paciente}}{{ASSINATURA:EXTERNO_ABERTO}}'
      + '{{ASSINATURA:12}}{{ASSINATURA:U7}}{{ASSINATURA:Compras}}{{ASSINATURA:}}';
    assert.deepStrictEqual(M.lerMarcadores(html).map(({ bruto, ...m }) => m), [
      { tipo: 'grupo', nome: 'Diretoria & Cia' },
      { tipo: 'usuario', nome: 'Ana' },
      { tipo: 'externo', nome: 'João' },
      { tipo: 'externo', variavel: 'paciente' },
      { tipo: 'aberto' },
      { tipo: 'grupo', grupoId: 12 },
      { tipo: 'usuario', usuarioId: 7 },
      { tipo: 'grupo', nome: 'Compras' },
    ]);
  });
  test('variáveis: preenche, remove as vazias e não deixa valor virar marcador', () => {
    const html = '<p>{{nome}} {{data}}</p>{{ASSINATURA:12}}';
    const r = M.aplicarVariaveis(html, { nome: '{{ASSINATURA:U1}} <b>' });
    assert.strictEqual(M.lerMarcadores(r).length, 1);
    assert.ok(!r.includes('{{data}}'));
    assert.ok(r.includes('&lt;b&gt;'));
  });
  test('caixa no lugar do marcador, com rótulo escapado', () => {
    const r = M.trocarMarcadores('<p>{{ASSINATURA:12}}</p><p>{{ASSINATURA:EXTERNO_ABERTO}}</p>', ['Grupo: <Diretoria>', 'Externo']);
    assert.ok(r.includes('data-assin="0"') && r.includes('data-assin="1"'));
    assert.ok(r.includes('ASSINMARK0X') && r.includes('ASSINMARK1X'));
    assert.ok(r.includes('Grupo: &lt;Diretoria&gt;'));
    assert.ok(!r.includes('{{ASSINATURA'));
  });
  test('tabela antiga em volta do marcador é retirada', () => {
    const r = M.desembrulhar('<table style="border:1px"><tr><td>{{ASSINATURA:3}}</td></tr></table>');
    assert.strictEqual(r, '<p>{{ASSINATURA:3}}</p>');
  });
  test('localizarCaixas acha a página e a posição da marca no PDF', async () => {
    const { StandardFonts } = require('pdf-lib');
    const d = await PDFDocument.create();
    d.addPage([595.28, 841.89]);
    const p2 = d.addPage([595.28, 841.89]);
    const f = await d.embedFont(StandardFonts.Helvetica);
    p2.drawText('ASSINMARK0X', { x: 59.528, y: 841.89 - 100 - 3.6, size: 4.5, font: f });
    const { paginas, caixas } = await M.localizarCaixas(Buffer.from(await d.save()), 2);
    assert.strictEqual(paginas, 2);
    assert.strictEqual(caixas[0].pagina, 2);
    assert.ok(Math.abs(caixas[0].normX - 0.1) < 1e-3);
    assert.ok(Math.abs(caixas[0].normY - 100 / 841.89) < 1e-3);
    assert.ok(Math.abs(caixas[0].normW - (M.CAIXA_PX.w * 0.75) / 595.28) < 1e-6);
    assert.strictEqual(caixas[1], null);
  });
});

describe('assinatura: conversão do módulo anterior', () => {
  const L = require('../services/assinatura/legado');

  test('alinha marcadores às assinaturas e descarta marcador sem assinatura', () => {
    const html = '<p>{{ASSINATURA:3}}</p><p>{{ASSINATURA:U9}}</p><p>{{ASSINATURA:5}}</p><p>{{ASSINATURA:3}}</p>';
    const ass = [
      { id: 1, placeholder_key: 'ASSINATURA:3' },
      { id: 2, placeholder_key: 'ASSINATURA:U9' },
      { id: 3, placeholder_key: 'ASSINATURA:7' },
    ];
    const r = L.alinharMarcadores(html, ass);
    assert.deepStrictEqual(r.ordem.map(a => a.id), [1, 2]);
    assert.deepStrictEqual(r.sobras.map(a => a.id), [3]);
    assert.strictEqual((r.html.match(/ASSINATURA/g) || []).length, 2);
  });
  test('assinatura feita vira campo assinado com o mesmo código e CPF só em dígitos', () => {
    const c = L.campoDaAssinatura({
      id: 10, status: 'assinado', grupo_id: 4, grupo_nome: 'Diretoria', usuario_id: 2,
      nome_assinante: 'Ana', cargo_assinante: 'Diretora', cpf_assinante: '529.982.247-25',
      ip_assinante: '200.1.1.1', data_hora: new Date('2026-01-02'), hash_assinatura: 'abcdef0123456789',
    });
    assert.strictEqual(c.tipo, 'grupo');
    assert.strictEqual(c.grupoId, 4);
    assert.strictEqual(c.status, 'assinado');
    assert.strictEqual(c.assinadoPorCpf, '52998224725');
    assert.strictEqual(c.codigoVerificacao, 'ABCDEF0123456789');
    assert.strictEqual(c.legadoAssinaturaId, 10);
  });
  test('pendente designado vira campo de usuário', () => {
    const c = L.campoDaAssinatura({ id: 11, status: 'pendente', usuario_designado_id: 8, designado_nome: 'Beto', grupo_id: null });
    assert.deepStrictEqual([c.tipo, c.usuarioId, c.status, c.rotulo], ['usuario', 8, 'pendente', 'Beto']);
    assert.strictEqual(L.campoDaAssinatura({ id: 12, status: 'pendente' }), null);
  });
});

describe('assinatura: localização do IP', () => {
  const Geo = require('../services/assinatura/geo');
  test('só IP público é consultado', () => {
    for (const ip of ['10.0.0.1', '192.168.1.5', '172.16.0.1', '127.0.0.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', 'x', '']) {
      assert.strictEqual(Geo.ipPublico(ip), false, ip);
    }
    for (const ip of ['200.1.2.3', '::ffff:177.73.0.1', '2804:14c::1']) assert.strictEqual(Geo.ipPublico(ip), true, ip);
  });
  test('interpreta ipapi.co e ipinfo.io (estado vira sigla)', () => {
    assert.deepStrictEqual(Geo.interpretar('ipapi', { city: 'Goiânia', region: 'Goiás', region_code: 'GO', country_code: 'BR' }), { cidade: 'Goiânia', uf: 'GO', pais: 'BR' });
    assert.deepStrictEqual(Geo.interpretar('ipinfo', { city: 'São Paulo', region: 'São Paulo', country: 'BR' }), { cidade: 'São Paulo', uf: 'SP', pais: 'BR' });
    assert.strictEqual(Geo.interpretar('ipapi', { error: true, reason: 'RateLimited' }), null);
    assert.strictEqual(Geo.interpretar('ipinfo', { bogon: true }), null);
  });
  test('texto do local no carimbo', () => {
    assert.strictEqual(Geo.textoLocal({ cidade: 'Goiânia', uf: 'GO', pais: 'BR' }), 'Goiânia/GO');
    assert.strictEqual(Geo.textoLocal({ cidade: null, uf: 'GO', pais: 'BR' }), 'GO');
    assert.strictEqual(Geo.textoLocal({ cidade: 'Lisboa', uf: '11', pais: 'PT' }), 'Lisboa, PT');
    assert.strictEqual(Geo.textoLocal({}), '');
    assert.strictEqual(K.linhasCarimbo({ assinado_por_nome: 'A', ip: '200.1.2.3' }, null)[1].texto, 'IP: 200.1.2.3');
  });
  test('GEOIP_DESLIGADO não consulta o serviço (e IP interno nunca é consultado)', async () => {
    const antes = process.env.GEOIP_DESLIGADO;
    process.env.GEOIP_DESLIGADO = 'true';
    try { assert.strictEqual(await Geo.localizarIp('200.1.2.3'), null); }
    finally { if (antes === undefined) delete process.env.GEOIP_DESLIGADO; else process.env.GEOIP_DESLIGADO = antes; }
    assert.strictEqual(await Geo.localizarIp('192.168.0.10'), null);
  });
});
