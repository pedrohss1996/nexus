// Assinatura digital — selo institucional (e-CNPJ A1, PAdES invisível).
//
// O selo garante integridade e origem do ARQUIVO; não torna qualificada a
// assinatura das pessoas (que continua "simples", como diz o carimbo).
// Vai sempre DEPOIS dos carimbos: qualquer alteração posterior o invalida.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const forge = require('node-forge');
const { PDFDocument } = require('pdf-lib');
const { pdflibAddPlaceholder } = require('@signpdf/placeholder-pdf-lib');
const { P12Signer } = require('@signpdf/signer-p12');
const signpdfMod = require('@signpdf/signpdf');

const signpdf = signpdfMod.default || signpdfMod;

// 8 KB (padrão do signpdf) não comporta a cadeia ICP-Brasil
const TAMANHO_ASSINATURA = 32768;
// OIDs ICP-Brasil gravados no certificado: e-CNPJ e e-CPF, já codificados em DER
const OID_ECNPJ = Buffer.from([0x06, 0x05, 0x60, 0x4c, 0x01, 0x03, 0x03]); // 2.16.76.1.3.3
const OID_ECPF = Buffer.from([0x06, 0x05, 0x60, 0x4c, 0x01, 0x03, 0x01]);  // 2.16.76.1.3.1
const DIAS_AVISO = 30;
const PASTA_RAIZES = path.join(__dirname, '..', '..', 'assets', 'icp-brasil');

// Raízes ICP-Brasil instaladas como PEM em assets/icp-brasil (opcional)
function carregarRaizes(pasta = PASTA_RAIZES) {
  try {
    return fs.readdirSync(pasta)
      .filter(n => /\.(pem|crt|cer)$/i.test(n))
      .map(n => new crypto.X509Certificate(fs.readFileSync(path.join(pasta, n))));
  } catch (_) {
    return [];
  }
}

// Lê o .pfx: certificados (X509Certificate) e se há chave privada
function lerPfx(pfx, senha) {
  let p12;
  try {
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(Buffer.from(pfx).toString('binary')));
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, String(senha || ''));
  } catch (e) {
    const err = new Error(/mac|password|invalid/i.test(e.message)
      ? 'Senha do certificado incorreta ou arquivo .pfx inválido.'
      : 'Não foi possível ler o arquivo .pfx.');
    err.status = 400;
    throw err;
  }
  const bags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
  const chaves = (p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || [])
    .concat(p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] || []);
  const certs = bags.filter(b => b.cert).map(b => {
    const der = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(b.cert)).getBytes(), 'binary');
    return new crypto.X509Certificate(der);
  });
  return { certs, temChave: chaves.length > 0 };
}

const cn = (dn) => {
  const m = String(dn || '').match(/(?:^|\n)CN=([^\n]+)/);
  return m ? m[1].trim() : String(dn || '').split('\n')[0];
};

/**
 * Valida o .pfx institucional. Recusa com a lista de motivos.
 * @returns {{ ok, erros: string[], avisos: string[], sujeito, emissor, expiraEm }}
 */
function validarPfx(pfx, senha, { raizes = carregarRaizes(), agora = new Date() } = {}) {
  const erros = [];
  const avisos = [];
  const { certs, temChave } = lerPfx(pfx, senha);
  if (!temChave) erros.push('O arquivo não contém a chave privada.');
  const folha = certs.find(c => !c.ca) || certs[0];
  if (!folha) {
    return { ok: false, erros: ['Nenhum certificado encontrado no arquivo.'], avisos, sujeito: null, emissor: null, expiraEm: null };
  }

  // 1. Cadeia até uma AC Raiz ICP-Brasil (sobe no máximo 10 níveis)
  const intermediarias = certs.filter(c => c !== folha);
  let atual = folha;
  let chegouNaRaiz = false;
  for (let i = 0; i < 10 && atual; i++) {
    const raiz = raizes.find(r => atual.checkIssued(r) && atual.verify(r.publicKey));
    if (raiz) { chegouNaRaiz = true; break; }
    const prox = intermediarias.find(c => c !== atual && atual.checkIssued(c) && atual.verify(c.publicKey));
    if (!prox || prox === atual) break;
    atual = prox;
  }
  const emissorIcp = /(?:^|\n)O=ICP-Brasil(?:\n|$)/.test(folha.issuer);
  if (!chegouNaRaiz) {
    if (!raizes.length) {
      avisos.push('As raízes ICP-Brasil não estão instaladas no servidor (assets/icp-brasil): a cadeia não foi conferida.');
    } else if (emissorIcp) {
      avisos.push('O arquivo não traz as ACs intermediárias; o emissor declara ICP-Brasil.');
    } else {
      erros.push('A cadeia do certificado não chega a uma AC Raiz ICP-Brasil.');
    }
  }

  // 2. Vigência da folha e das ACs presentes
  for (const c of certs) {
    const de = new Date(c.validFrom);
    const ate = new Date(c.validTo);
    const quem = c === folha ? 'O certificado' : `A AC "${cn(c.subject)}"`;
    if (agora < de) erros.push(`${quem} ainda não está válido (a partir de ${de.toLocaleDateString('pt-BR')}).`);
    if (agora > ate) erros.push(`${quem} venceu em ${ate.toLocaleDateString('pt-BR')}.`);
  }

  // 3. Tem de ser e-CNPJ
  if (!folha.raw.includes(OID_ECNPJ)) {
    erros.push(folha.raw.includes(OID_ECPF)
      ? 'Este é um certificado e-CPF (pessoa física). O selo exige o e-CNPJ da instituição.'
      : 'O certificado não é um e-CNPJ ICP-Brasil (OID 2.16.76.1.3.3 ausente).');
  }

  // 5. Vencimento próximo
  const expiraEm = new Date(folha.validTo);
  const dias = Math.floor((expiraEm - agora) / 86400000);
  if (dias >= 0 && dias < DIAS_AVISO) avisos.push(`O certificado vence em ${dias} dia(s).`);

  return { ok: erros.length === 0, erros, avisos, sujeito: cn(folha.subject), emissor: cn(folha.issuer), expiraEm };
}

/**
 * Sela o PDF (já carimbado) com o .pfx.
 * @returns {Promise<Buffer>}
 */
async function selarPdf(bytes, { pfx, senha, nome, motivo = 'Documento assinado eletronicamente', local = 'Brasil' }) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  pdflibAddPlaceholder({
    pdfDoc: doc, reason: motivo, name: nome || 'Instituição', location: local,
    contactInfo: '', signatureLength: TAMANHO_ASSINATURA,
  });
  const comPlaceholder = Buffer.from(await doc.save({ useObjectStreams: false }));
  return Buffer.from(await signpdf.sign(comPlaceholder, new P12Signer(Buffer.from(pfx), { passphrase: String(senha || '') })));
}

module.exports = { validarPfx, selarPdf, lerPfx, carregarRaizes, TAMANHO_ASSINATURA, OID_ECNPJ, OID_ECPF };
