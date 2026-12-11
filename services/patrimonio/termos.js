// Patrimônio: termos assinados pelo módulo Assinaturas
//
// Termo de transferência, de responsabilidade, de baixa e o relatório do
// inventário. Cada termo vira um documento do módulo Assinaturas com um
// assinante designado por pessoa; o PDF assinado é montado por lá
// (/assinaturas-doc/pdf-assinado/:token). Aqui fica o registro do termo
// (número, bens, movimentação/inventário de origem) e o texto do documento.

const regras = require('./regras');
const Bens = require('./bens');
const Assin = require('../assinaturasDocumentos');

const esc = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const moeda = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

function dataBR(v) {
  if (!v) return '—';
  const d = v instanceof Date ? v : new Date(String(v).length === 10 ? `${v}T12:00:00` : v);
  return d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

// ── Peças do documento ─────────────────────────────────────────────────────
function cabecalho(instituicao, titulo, numero, unidade) {
  return `
<div style="font-family:Arial,Helvetica,sans-serif;color:#111;font-size:10pt;">
  <div style="border-bottom:2px solid #1e3a6e;padding-bottom:8px;margin-bottom:14px;display:flex;justify-content:space-between;align-items:flex-end;">
    <div>
      <div style="font-size:8pt;letter-spacing:.12em;color:#1e3a6e;font-weight:700;">${esc(instituicao)}</div>
      <div style="font-size:15pt;font-weight:700;margin-top:2px;">${esc(titulo)}</div>
      <div style="font-size:9pt;color:#555;margin-top:2px;">${esc(unidade)}</div>
    </div>
    <div style="text-align:right;font-size:9pt;color:#555;">
      <div style="font-weight:700;color:#111;font-size:11pt;">${esc(numero)}</div>
      <div>Emitido em ${esc(dataBR(new Date()))}</div>
    </div>
  </div>`;
}

const rodape = '</div>';

function tabelaBens(bens, { comValores = false, comResponsavel = false } = {}) {
  const th = (t, extra = '') => `<th style="text-align:left;border-bottom:1px solid #999;padding:4px 6px;font-size:8.5pt;${extra}">${t}</th>`;
  const td = (t, extra = '') => `<td style="border-bottom:1px solid #ddd;padding:4px 6px;font-size:8.5pt;vertical-align:top;${extra}">${t}</td>`;
  const hoje = new Date();
  let total = 0;
  let totalLiq = 0;
  const linhas = bens.map(b => {
    const dep = regras.depreciacao({ valor: b.valor_aquisicao, residual: b.valor_residual, vidaUtil: b.vida_util_meses, dataAquisicao: b.data_aquisicao_iso }, b.baixado_em || hoje);
    total += Number(b.valor_aquisicao) || 0;
    totalLiq += dep.liquido;
    return `<tr>
      ${td(`<strong style="font-family:monospace;">${esc(b.plaqueta)}</strong>`)}
      ${td(`${esc(b.descricao)}${b.marca || b.modelo ? `<br><span style="color:#666;">${esc([b.marca, b.modelo].filter(Boolean).join(' / '))}</span>` : ''}`)}
      ${td(esc(b.numero_serie || '—'))}
      ${td(esc(b.setor_nome))}
      ${comResponsavel ? td(esc(b.responsavel_nome)) : ''}
      ${td(esc(regras.ESTADOS[b.estado_conservacao] || ''))}
      ${comValores ? td(esc(moeda(b.valor_aquisicao)), 'text-align:right;white-space:nowrap;') + td(esc(moeda(dep.liquido)), 'text-align:right;white-space:nowrap;') : ''}
    </tr>`;
  }).join('');
  return `
  <table style="width:100%;border-collapse:collapse;margin:8px 0 14px;">
    <thead><tr>${th('Plaqueta')}${th('Descrição')}${th('Nº de série')}${th('Setor')}${comResponsavel ? th('Responsável') : ''}${th('Estado')}${comValores ? th('Valor de aquisição', 'text-align:right;') + th('Valor líquido', 'text-align:right;') : ''}</tr></thead>
    <tbody>${linhas}</tbody>
    ${comValores ? `<tfoot><tr><td colspan="${comResponsavel ? 6 : 5}" style="padding:5px 6px;font-size:8.5pt;font-weight:700;text-align:right;">Total (${bens.length} ${bens.length === 1 ? 'bem' : 'bens'})</td><td style="padding:5px 6px;font-size:8.5pt;font-weight:700;text-align:right;white-space:nowrap;">${esc(moeda(total))}</td><td style="padding:5px 6px;font-size:8.5pt;font-weight:700;text-align:right;white-space:nowrap;">${esc(moeda(totalLiq))}</td></tr></tfoot>` : ''}
  </table>`;
}

function paragrafo(t) {
  return `<p style="margin:0 0 8px;line-height:1.45;text-align:justify;">${t}</p>`;
}

function quadro(pares) {
  return `<table style="width:100%;border-collapse:collapse;margin:4px 0 12px;font-size:9pt;">${pares.map(([k, v]) => `
    <tr><td style="padding:3px 8px 3px 0;color:#555;width:28%;vertical-align:top;">${esc(k)}</td><td style="padding:3px 0;vertical-align:top;">${v}</td></tr>`).join('')}</table>`;
}

// Bloco de assinatura: rótulo + marcador que o módulo Assinaturas substitui
function assinaturas(lista) {
  return `<div style="margin-top:22px;">${lista.map(a => `
    <div style="margin-top:14px;page-break-inside:avoid;">
      <div style="font-size:8.5pt;color:#555;">${esc(a.papel)}: <strong style="color:#111;">${esc(a.nome)}</strong></div>
      {{${Assin.marcador({ usuarioId: a.usuarioId })}}}
    </div>`).join('')}</div>`;
}

// ── Gravação ───────────────────────────────────────────────────────────────
async function nomeInstituicao(db) {
  const r = await db.query("SELECT valor FROM patrimonio_config WHERE chave = 'etiqueta_titulo'");
  return (r.rows[0] && r.rows[0].valor) || 'INSTITUTO SINERGIA';
}

async function nomesUsuarios(db, ids) {
  const r = await db.query('SELECT id, nome, cargo FROM usuarios WHERE id = ANY($1::int[])', [ids]);
  return new Map(r.rows.map(u => [u.id, u]));
}

// Registra o termo, monta o documento e pede as assinaturas (na transação db).
// Devolve { termo, pedido, titulo } — depois do COMMIT chame avisar(res).
async function criar(db, { tipo, unidadeId, unidadeNome, responsavelId = null, movimentacaoId = null, inventarioId = null,
  bemIds = [], assinantes, criadoPor, ip = null, corpo }) {
  const seq = (await db.query("SELECT nextval('patrimonio_termo_seq') AS n")).rows[0].n;
  const numero = `TRM-${String(seq).padStart(6, '0')}`;
  const termo = (await db.query(
    `INSERT INTO patrimonio_termos (numero, tipo, unidade_id, responsavel_id, movimentacao_id, inventario_id, criado_por)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [numero, tipo, unidadeId, responsavelId, movimentacaoId, inventarioId, criadoPor]
  )).rows[0];
  for (const id of bemIds) {
    await db.query('INSERT INTO patrimonio_termo_itens (termo_id, bem_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [termo.id, id]);
  }

  const instituicao = await nomeInstituicao(db);
  const nomes = await nomesUsuarios(db, assinantes.map(a => a.usuarioId));
  const lista = assinantes.map(a => ({ ...a, nome: (nomes.get(a.usuarioId) || {}).nome || `Usuário ${a.usuarioId}` }));
  const titulo = `${regras.TIPOS_TERMO[tipo]} ${numero}`;
  const html = cabecalho(instituicao, regras.TIPOS_TERMO[tipo], numero, unidadeNome) + corpo + assinaturas(lista) + rodape;

  const pedido = await Assin.pedirAssinaturas(db, {
    titulo: `${titulo} — ${unidadeNome}`,
    html,
    unidadeId,
    geradoPor: criadoPor,
    assinantes: lista.map(a => ({ usuarioId: a.usuarioId })),
    origem: 'patrimonio_termo',
    origemId: termo.id,
    nomeArquivo: `${numero}.pdf`,
  });
  await db.query('UPDATE patrimonio_termos SET documento_gerado_id = $2 WHERE id = $1', [termo.id, pedido.documentoId]);
  for (const id of bemIds) {
    await Bens.registrar(db, { bemId: id, evento: 'termo', descricao: `${titulo} enviado para assinatura`, usuarioId: criadoPor, ip });
  }
  return { termo: { ...termo, documento_gerado_id: pedido.documentoId }, pedido, titulo };
}

// Depois do COMMIT: avisa os assinantes
async function avisar(resultado) {
  if (resultado && resultado.pedido) await Assin.avisarAssinantes(resultado.pedido, resultado.titulo);
}

// ── Termos de cada tipo ────────────────────────────────────────────────────
// Responsabilidade: assinado pelo responsável. `bemIds` = bens sob sua guarda
// (todos, ou só os que acabou de receber).
async function responsabilidade(db, { responsavelId, unidadeId, bemIds, criadoPor, ip, movimentacaoId = null, inventarioId = null, motivo = null }) {
  const bens = await Bens.bensDetalhados(db, bemIds);
  if (!bens.length) return null;
  const un = (await db.query('SELECT nome FROM unidades WHERE id = $1', [unidadeId])).rows[0];
  const resp = (await nomesUsuarios(db, [responsavelId])).get(responsavelId) || {};
  const corpo =
    paragrafo(`Eu, <strong>${esc(resp.nome)}</strong>${resp.cargo ? `, ${esc(resp.cargo)}` : ''}, declaro que recebi e mantenho sob minha guarda e responsabilidade os bens patrimoniais relacionados abaixo, na unidade <strong>${esc(un && un.nome)}</strong>.`) +
    (motivo ? paragrafo(`<em>${esc(motivo)}</em>`) : '') +
    tabelaBens(bens) +
    paragrafo('Comprometo-me a zelar pela guarda e conservação dos bens, a usá-los apenas nas atividades do Instituto, a não os retirar do local sem a movimentação registrada no sistema e a comunicar imediatamente ao setor de Patrimônio qualquer dano, extravio, furto ou necessidade de manutenção.');
  return criar(db, {
    tipo: 'responsabilidade', unidadeId, unidadeNome: un && un.nome, responsavelId, movimentacaoId, inventarioId,
    bemIds: bens.map(b => b.id), criadoPor, ip, corpo,
    assinantes: [{ usuarioId: responsavelId, papel: 'Responsável pelos bens' }],
  });
}

// Transferência: assinada pela origem (quem aprovou) e pelo destino (novo responsável)
async function transferencia(db, { mov, bemIds, criadoPor, ip }) {
  const bens = await Bens.bensDetalhados(db, bemIds);
  const r = (await db.query(
    `SELECT uo.nome AS origem, ud.nome AS destino, s.nome AS setor, rd.nome AS responsavel,
            coalesce(cc.codigo || ' — ', '') || cc.nome AS centro, so.nome AS solicitante
       FROM patrimonio_movimentacoes m
       JOIN unidades uo ON uo.id = m.unidade_origem_id
       JOIN unidades ud ON ud.id = m.unidade_destino_id
       LEFT JOIN patrimonio_setores s ON s.id = m.setor_destino_id
       LEFT JOIN usuarios rd ON rd.id = m.responsavel_destino_id
       LEFT JOIN centros_custo cc ON cc.id = m.centro_custo_destino_id
       JOIN usuarios so ON so.id = m.solicitado_por
      WHERE m.id = $1`, [mov.id]
  )).rows[0];
  const corpo =
    quadro([
      ['Movimentação', `<strong>${esc(mov.numero)}</strong>`],
      ['Origem', esc(r.origem)],
      ['Destino', `${esc(r.destino)} — ${esc(r.setor || '')}`],
      ['Novo responsável', esc(r.responsavel || '')],
      ['Centro de custo de destino', esc(r.centro || '')],
      ['Solicitado por', esc(r.solicitante)],
      ['Motivo', esc(mov.motivo)],
    ]) +
    tabelaBens(bens, { comValores: true }) +
    paragrafo('A unidade de origem entrega e a unidade de destino recebe os bens acima, que ficam em trânsito até a confirmação do recebimento no sistema. Bens de parceria seguem vinculados ao instrumento de origem.');
  const origem = mov.aprovado_por || mov.solicitado_por;
  const assinantes = [{ usuarioId: origem, papel: 'Pela unidade de origem' }];
  if (mov.responsavel_destino_id && mov.responsavel_destino_id !== origem) {
    assinantes.push({ usuarioId: mov.responsavel_destino_id, papel: 'Pela unidade de destino (novo responsável)' });
  }
  return criar(db, {
    tipo: 'transferencia', unidadeId: mov.unidade_origem_id, unidadeNome: `${r.origem} → ${r.destino}`, movimentacaoId: mov.id,
    responsavelId: mov.responsavel_destino_id, bemIds: bens.map(b => b.id), criadoPor, ip, corpo, assinantes,
  });
}

// Baixa: assinada por quem pediu e por quem aprovou (Diretoria)
async function baixa(db, { mov, bemIds, criadoPor, ip }) {
  const bens = await Bens.bensDetalhados(db, bemIds);
  const r = (await db.query(
    `SELECT un.nome AS unidade, so.nome AS solicitante, ap.nome AS aprovador
       FROM patrimonio_movimentacoes m JOIN unidades un ON un.id = m.unidade_origem_id
       JOIN usuarios so ON so.id = m.solicitado_por LEFT JOIN usuarios ap ON ap.id = m.aprovado_por
      WHERE m.id = $1`, [mov.id]
  )).rows[0];
  const anexos = (await db.query('SELECT tipo, nome_original FROM patrimonio_movimentacao_arquivos WHERE movimentacao_id = $1 ORDER BY id', [mov.id])).rows;
  const corpo =
    quadro([
      ['Movimentação', `<strong>${esc(mov.numero)}</strong>`],
      ['Motivo da baixa', esc(regras.MOTIVOS_BAIXA[mov.motivo_baixa])],
      ['Data da baixa', esc(dataBR(mov.data_baixa))],
      ...(mov.valor_baixa != null ? [['Valor da venda', esc(moeda(mov.valor_baixa))]] : []),
      ['Justificativa', esc(mov.motivo)],
      ['Solicitado por', esc(r.solicitante)],
      ['Aprovado por', esc(r.aprovador || '')],
      ['Documentos anexados', anexos.map(a => `${esc(regras.TIPOS_ARQ_MOV[a.tipo])}: ${esc(a.nome_original)}`).join('<br>') || '—'],
    ]) +
    tabelaBens(bens, { comValores: true }) +
    paragrafo('Os bens acima deixam o patrimônio ativo do Instituto. A ficha, o histórico e os anexos permanecem guardados para consulta e auditoria pelo prazo legal (no mínimo 10 anos após a baixa).');
  const assinantes = [{ usuarioId: mov.solicitado_por, papel: 'Solicitante' }];
  if (mov.aprovado_por) assinantes.push({ usuarioId: mov.aprovado_por, papel: 'Diretoria Estatutária' });
  return criar(db, {
    tipo: 'baixa', unidadeId: mov.unidade_origem_id, unidadeNome: r.unidade, movimentacaoId: mov.id,
    bemIds: bens.map(b => b.id), criadoPor, ip, corpo, assinantes,
  });
}

// Relatório do inventário: assinado pela comissão e pelo gestor da unidade
async function inventario(db, { inv, resumo, listas, comissao, criadoPor, ip }) {
  const un = (await db.query('SELECT nome FROM unidades WHERE id = $1', [inv.unidade_id])).rows[0];
  const secao = (titulo, bens, vazio, extra = {}) => `
    <div style="font-weight:700;margin-top:12px;font-size:10pt;">${esc(titulo)} (${bens.length})</div>
    ${bens.length ? tabelaBens(bens, extra) : `<p style="color:#666;font-size:9pt;margin:4px 0 8px;">${esc(vazio)}</p>`}`;
  const achados = listas.achados.length
    ? `<ul style="margin:4px 0 8px;font-size:9pt;">${listas.achados.map(a => `<li>${a.tipo === 'outra_unidade' ? `Bem de outra unidade: <strong>${esc(a.plaqueta)}</strong> — ` : 'Sem registro: '}${esc(a.descricao)}${a.setor_nome ? ` (${esc(a.setor_nome)})` : ''}</li>`).join('')}</ul>`
    : '<p style="color:#666;font-size:9pt;margin:4px 0 8px;">Nenhum.</p>';
  const corpo =
    quadro([
      ['Inventário', `<strong>${esc(inv.numero)}</strong>`],
      ['Data de referência', esc(dataBR(inv.data_referencia))],
      ['Aberto em', esc(dataBR(inv.aberto_em))],
      ['Encerrado em', esc(dataBR(new Date()))],
      ['Bens esperados', String(resumo.esperados)],
      ['Conferidos', String(resumo.conferidos)],
      ['Em local diferente do cadastrado', String(resumo.localDiferente)],
      ['Não localizados', String(resumo.naoLocalizados)],
      ['Fora da unidade (manutenção/cessão)', String(resumo.foraJustificado)],
      ['Achados sem registro / de outra unidade', String(resumo.achados)],
    ]) +
    secao('Bens não localizados', listas.naoLocalizados, 'Todos os bens foram localizados.', { comValores: true, comResponsavel: true }) +
    secao('Bens em local diferente do cadastrado', listas.localDiferente, 'Nenhum.') +
    `<div style="font-weight:700;margin-top:12px;font-size:10pt;">Achados (${listas.achados.length})</div>${achados}` +
    paragrafo('Os bens não localizados passam à situação "não localizado" e geram pendência de apuração. A relação completa dos bens conferidos fica no sistema (Patrimônio › Inventários).');
  const assinantes = comissao.map(id => ({ usuarioId: id, papel: 'Comissão de inventário' }));
  if (!comissao.includes(inv.gestor_id)) assinantes.push({ usuarioId: inv.gestor_id, papel: 'Gestor da unidade' });
  return criar(db, {
    tipo: 'inventario', unidadeId: inv.unidade_id, unidadeNome: un && un.nome, inventarioId: inv.id,
    bemIds: [], criadoPor, ip, corpo, assinantes,
  });
}

// Termos de um bem, de uma movimentação ou de um inventário, com a situação
// das assinaturas
async function listar(db, { bemId = null, movimentacaoId = null, inventarioId = null, responsavelId = null, unidadeIds = null, limite = 100 }) {
  const where = [];
  const valores = [];
  const p = (v) => { valores.push(v); return `$${valores.length}`; };
  if (bemId) where.push(`t.id IN (SELECT termo_id FROM patrimonio_termo_itens WHERE bem_id = ${p(bemId)})`);
  if (movimentacaoId) where.push(`t.movimentacao_id = ${p(movimentacaoId)}`);
  if (inventarioId) where.push(`t.inventario_id = ${p(inventarioId)}`);
  if (responsavelId) where.push(`t.responsavel_id = ${p(responsavelId)}`);
  if (unidadeIds) where.push(`t.unidade_id = ANY(${p(unidadeIds)}::int[])`);
  const r = await db.query(
    `SELECT t.*, u.nome AS unidade_nome, rp.nome AS responsavel_nome, cp.nome AS criado_por_nome,
            (SELECT COUNT(*)::int FROM patrimonio_termo_itens i WHERE i.termo_id = t.id) AS total_bens
       FROM patrimonio_termos t
       JOIN unidades u ON u.id = t.unidade_id
       LEFT JOIN usuarios rp ON rp.id = t.responsavel_id
       LEFT JOIN usuarios cp ON cp.id = t.criado_por
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY t.criado_em DESC, t.id DESC
      LIMIT ${parseInt(limite, 10) || 100}`,
    valores
  );
  const sit = await Assin.situacao(db, r.rows.map(t => t.documento_gerado_id));
  return r.rows.map(t => ({ ...t, assinatura: sit.get(t.documento_gerado_id) || null }));
}

module.exports = { responsabilidade, transferencia, baixa, inventario, avisar, listar, esc, dataBR };
