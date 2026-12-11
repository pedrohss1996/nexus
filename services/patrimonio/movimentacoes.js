// Patrimônio: movimentações (fase 2)
//
// Toda mudança de unidade, setor, responsável ou situação passa por aqui
// (regra 10.3), nunca pela edição da ficha:
//   - transferência entre unidades: solicitada → aprovada pelo gestor da origem
//     (+ aceite do Patrimônio se for bem de parceria) → em trânsito →
//     recebida pelo gestor do destino (ou recusada, voltando à origem);
//   - mudança de setor/responsável na mesma unidade: aprovada pelo gestor;
//   - manutenção e cessão: saída e retorno;
//   - baixa: com os anexos exigidos pelo motivo e aprovação da Diretoria.
// Etapas que o próprio solicitante já pode cumprir são registradas na hora
// (ex.: gestor da origem pedindo a transferência já a aprova).
//
// Cada função recebe a transação `db` e o ator { ctx, usuarioId, ip }; as
// mudanças nos bens e o histórico são gravados na mesma transação. Os avisos
// são devolvidos em `efeitos` para o controller enviar depois do COMMIT.

const regras = require('./regras');
const Bens = require('./bens');
const Termos = require('./termos');

const { ErroPatrimonio } = regras;

const SELECT_MOV = `
  SELECT m.*,
         uo.nome AS unidade_origem_nome, ud.nome AS unidade_destino_nome,
         sd.nome AS setor_destino_nome, rd.nome AS responsavel_destino_nome,
         coalesce(cc.codigo || ' — ', '') || cc.nome AS centro_custo_destino_nome,
         coalesce(nullif(f.nome_fantasia, ''), nullif(f.razao_social, ''), f.nome) AS fornecedor_nome,
         ct.codigo AS contrato_codigo,
         so.nome AS solicitado_por_nome, ap.nome AS aprovado_por_nome, ac.nome AS aceite_patrimonio_por_nome,
         rp.nome AS reprovado_por_nome, rc.nome AS recebido_por_nome,
         to_char(m.data_saida, 'YYYY-MM-DD') AS data_saida_iso,
         to_char(m.previsao_retorno, 'YYYY-MM-DD') AS previsao_retorno_iso,
         to_char(m.data_retorno, 'YYYY-MM-DD') AS data_retorno_iso,
         to_char(m.data_baixa, 'YYYY-MM-DD') AS data_baixa_iso
    FROM patrimonio_movimentacoes m
    JOIN unidades uo ON uo.id = m.unidade_origem_id
    LEFT JOIN unidades ud ON ud.id = m.unidade_destino_id
    LEFT JOIN patrimonio_setores sd ON sd.id = m.setor_destino_id
    LEFT JOIN usuarios rd ON rd.id = m.responsavel_destino_id
    LEFT JOIN centros_custo cc ON cc.id = m.centro_custo_destino_id
    LEFT JOIN fornecedores f ON f.id = m.fornecedor_id
    LEFT JOIN contratos ct ON ct.id = m.contrato_id
    JOIN usuarios so ON so.id = m.solicitado_por
    LEFT JOIN usuarios ap ON ap.id = m.aprovado_por
    LEFT JOIN usuarios ac ON ac.id = m.aceite_patrimonio_por
    LEFT JOIN usuarios rp ON rp.id = m.reprovado_por
    LEFT JOIN usuarios rc ON rc.id = m.recebido_por`;

// ── Consultas ──────────────────────────────────────────────────────────────
async function buscar(db, id, { travar = false } = {}) {
  if (travar) {
    const t = await db.query('SELECT id FROM patrimonio_movimentacoes WHERE id = $1 FOR UPDATE', [id]);
    if (!t.rows[0]) return null;
  }
  const r = await db.query(`${SELECT_MOV} WHERE m.id = $1`, [id]);
  return r.rows[0] || null;
}

async function buscarPorNumero(db, numero) {
  const r = await db.query(`${SELECT_MOV} WHERE m.numero = $1`, [String(numero || '').trim().toUpperCase()]);
  return r.rows[0] || null;
}

async function itens(db, movId) {
  const r = await db.query(
    `SELECT i.*, b.plaqueta, b.descricao, b.situacao, b.origem_recurso, b.instrumento, b.valor_aquisicao,
            b.valor_residual, b.vida_util_meses, to_char(b.data_aquisicao, 'YYYY-MM-DD') AS data_aquisicao,
            b.estado_conservacao, b.responsavel_id, b.unidade_id,
            so.nome AS setor_origem_nome, ro.nome AS responsavel_origem_nome
       FROM patrimonio_movimentacao_itens i
       JOIN patrimonio_bens b ON b.id = i.bem_id
       JOIN patrimonio_setores so ON so.id = i.setor_origem_id
       JOIN usuarios ro ON ro.id = i.responsavel_origem_id
      WHERE i.movimentacao_id = $1
      ORDER BY b.plaqueta`,
    [movId]
  );
  return r.rows;
}

async function arquivos(db, movId) {
  const r = await db.query(
    `SELECT a.*, u.nome AS criado_por_nome FROM patrimonio_movimentacao_arquivos a
       LEFT JOIN usuarios u ON u.id = a.criado_por
      WHERE a.movimentacao_id = $1 ORDER BY a.id`,
    [movId]
  );
  return r.rows;
}

// Quem enxerga a movimentação: quem vê tudo, gestor da origem ou do destino,
// quem pediu, o novo responsável e os responsáveis pelos bens
function filtroVisibilidade(ctx, n) {
  if (ctx.verTudo) return { sql: '', valores: [] };
  return {
    sql: ` AND (m.unidade_origem_id = ANY($${n}::int[]) OR m.unidade_destino_id = ANY($${n}::int[])
               OR m.solicitado_por = $${n + 1} OR m.responsavel_destino_id = $${n + 1}
               OR EXISTS (SELECT 1 FROM patrimonio_movimentacao_itens vi JOIN patrimonio_bens vb ON vb.id = vi.bem_id
                           WHERE vi.movimentacao_id = m.id AND (vb.responsavel_id = $${n + 1} OR vi.responsavel_origem_id = $${n + 1})))`,
    valores: [[...ctx.unidadesGestor], ctx.userId],
  };
}

async function podeVer(db, ctx, movId) {
  const vis = filtroVisibilidade(ctx, 2);
  const r = await db.query(`SELECT 1 FROM patrimonio_movimentacoes m WHERE m.id = $1 ${vis.sql}`, [movId, ...vis.valores]);
  return r.rows.length > 0;
}

async function listar(db, filtros, ctx, { porPagina = 50, offset = 0 } = {}) {
  const where = ['1=1'];
  const valores = [];
  const p = (v) => { valores.push(v); return `$${valores.length}`; };
  const vis = filtroVisibilidade(ctx, valores.length + 1);
  if (vis.sql) { where.push(vis.sql.replace(/^ AND /, '')); valores.push(...vis.valores); }
  if (filtros.tipo && regras.TIPOS_MOV[filtros.tipo]) where.push(`m.tipo = ${p(filtros.tipo)}`);
  if (filtros.status === 'abertas') where.push(`m.status = ANY(${p(regras.STATUS_MOV_ABERTOS)}::text[])`);
  else if (filtros.status && regras.STATUS_MOV[filtros.status]) where.push(`m.status = ${p(filtros.status)}`);
  const un = regras.inteiro(filtros.unidade_id);
  if (un) { const x = p(un); where.push(`(m.unidade_origem_id = ${x} OR m.unidade_destino_id = ${x})`); }
  if (filtros.busca) {
    const t = p(`%${String(filtros.busca).trim()}%`);
    where.push(`(m.numero ILIKE ${t} OR m.motivo ILIKE ${t} OR EXISTS (SELECT 1 FROM patrimonio_movimentacao_itens bi JOIN patrimonio_bens bb ON bb.id = bi.bem_id
                 WHERE bi.movimentacao_id = m.id AND (bb.plaqueta ILIKE ${t} OR bb.descricao ILIKE ${t})))`);
  }
  if (filtros.de) where.push(`m.solicitado_em >= ${p(filtros.de)}::date`);
  if (filtros.ate) where.push(`m.solicitado_em < ${p(filtros.ate)}::date + 1`);
  const r = await db.query(
    `SELECT m.id, m.numero, m.tipo, m.status, m.motivo, m.solicitado_em, m.concluido_em, m.previsao_retorno,
            m.unidade_origem_id, m.unidade_destino_id, m.motivo_baixa,
            uo.nome AS unidade_origem_nome, ud.nome AS unidade_destino_nome, so.nome AS solicitado_por_nome,
            (SELECT COUNT(*)::int FROM patrimonio_movimentacao_itens i WHERE i.movimentacao_id = m.id) AS total_bens,
            (SELECT string_agg(b.plaqueta, ', ' ORDER BY b.plaqueta) FROM (SELECT bb.plaqueta FROM patrimonio_movimentacao_itens ii
               JOIN patrimonio_bens bb ON bb.id = ii.bem_id WHERE ii.movimentacao_id = m.id ORDER BY bb.plaqueta LIMIT 3) b) AS plaquetas,
            COUNT(*) OVER() AS _total
       FROM patrimonio_movimentacoes m
       JOIN unidades uo ON uo.id = m.unidade_origem_id
       LEFT JOIN unidades ud ON ud.id = m.unidade_destino_id
       JOIN usuarios so ON so.id = m.solicitado_por
      WHERE ${where.join(' AND ')}
      ORDER BY (m.status = ANY('{solicitada,aguardando_patrimonio,em_transito,em_andamento}'::text[])) DESC, m.solicitado_em DESC, m.id DESC
      LIMIT ${p(porPagina)} OFFSET ${p(offset)}`,
    valores
  );
  return r.rows;
}

// Movimentações de um bem (ficha)
async function doBem(db, bemId) {
  const r = await db.query(
    `SELECT m.id, m.numero, m.tipo, m.status, m.solicitado_em, m.concluido_em, uo.nome AS unidade_origem_nome, ud.nome AS unidade_destino_nome
       FROM patrimonio_movimentacao_itens i
       JOIN patrimonio_movimentacoes m ON m.id = i.movimentacao_id
       JOIN unidades uo ON uo.id = m.unidade_origem_id
       LEFT JOIN unidades ud ON ud.id = m.unidade_destino_id
      WHERE i.bem_id = $1
      ORDER BY m.solicitado_em DESC, m.id DESC LIMIT 30`,
    [bemId]
  );
  return r.rows;
}

// Movimentação aberta (número) por bem e inventário aberto (número) por unidade
async function travas(db, bemIds, unidadeIds) {
  const [m, inv] = await Promise.all([
    db.query(
      `SELECT i.bem_id, m.numero FROM patrimonio_movimentacao_itens i
         JOIN patrimonio_movimentacoes m ON m.id = i.movimentacao_id
        WHERE i.bem_id = ANY($1::int[]) AND m.status = ANY($2::text[])`,
      [bemIds, regras.STATUS_MOV_ABERTOS]
    ),
    db.query("SELECT unidade_id, numero FROM patrimonio_inventarios WHERE status = 'aberto' AND unidade_id = ANY($1::int[])", [unidadeIds]),
  ]);
  return {
    mov: new Map(m.rows.map(x => [x.bem_id, x.numero])),
    inv: new Map(inv.rows.map(x => [x.unidade_id, x.numero])),
  };
}

// ── Validações de entrada ──────────────────────────────────────────────────
// Bens escolhidos para a movimentação: existem, o ator pode movimentá-los,
// estão livres e são todos da mesma unidade. Trava as linhas (FOR UPDATE).
async function bensParaMovimentar(db, ator, ids, tipo) {
  const lista = [...new Set((Array.isArray(ids) ? ids : [ids]).map(regras.inteiro).filter(Boolean))].slice(0, regras.MAX_LOTE);
  if (!lista.length) throw new ErroPatrimonio('Escolha ao menos um bem.');
  const r = await db.query(
    `SELECT b.* FROM patrimonio_bens b WHERE b.id = ANY($1::int[]) ORDER BY b.plaqueta FOR UPDATE`,
    [lista]
  );
  const bens = r.rows;
  if (bens.length !== lista.length) throw new ErroPatrimonio('Algum bem escolhido não foi encontrado.');
  const unidades = [...new Set(bens.map(b => b.unidade_id))];
  if (unidades.length > 1) throw new ErroPatrimonio('Escolha bens de uma única unidade por movimentação.');
  const t = await travas(db, lista, unidades);
  const erros = [];
  for (const b of bens) {
    if (!regras.podeVerBem(ator.ctx, b) || !regras.podeSolicitar(ator.ctx, b, tipo)) {
      erros.push(`${b.plaqueta}: você não pode pedir esta movimentação para este bem.`);
      continue;
    }
    const bloqueio = regras.bloqueioMovimentacao(b, tipo, { movimentacaoAberta: t.mov.get(b.id), inventarioAberto: t.inv.get(b.unidade_id) });
    if (bloqueio) erros.push(bloqueio);
  }
  if (erros.length) throw new ErroPatrimonio(erros.join(' '));
  return bens;
}

// Destino dentro de uma unidade: setor, responsável e centro de custo válidos
async function conferirDestino(db, unidadeId, { setorId, responsavelId, centroCustoId }) {
  const erros = [];
  const um = async (sql, params) => (await db.query(sql, params)).rows[0];
  if (setorId && !await um('SELECT 1 FROM patrimonio_setores WHERE id = $1 AND unidade_id = $2 AND ativo = true', [setorId, unidadeId])) {
    erros.push('O setor de destino não é da unidade de destino.');
  }
  if (responsavelId && !(await Bens.responsaveisIds(unidadeId, db)).has(responsavelId)) {
    erros.push('O novo responsável não tem acesso à unidade de destino.');
  }
  if (centroCustoId && !await um('SELECT 1 FROM centros_custo WHERE id = $1 AND ativo = true AND (unidade_id = $2 OR unidade_id IS NULL)', [centroCustoId, unidadeId])) {
    erros.push('O centro de custo de destino não é da unidade de destino.');
  }
  if (erros.length) throw new ErroPatrimonio(erros.join(' '));
}

async function novoNumero(db) {
  const n = (await db.query("SELECT nextval('patrimonio_movimentacao_seq') AS n")).rows[0].n;
  return `MOV-${String(n).padStart(6, '0')}`;
}

async function inserirItens(db, movId, bens) {
  for (const b of bens) {
    await db.query(
      `INSERT INTO patrimonio_movimentacao_itens
         (movimentacao_id, bem_id, unidade_origem_id, setor_origem_id, responsavel_origem_id, centro_custo_origem_id, situacao_anterior)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [movId, b.id, b.unidade_id, b.setor_id, b.responsavel_id, b.centro_custo_id, b.situacao]
    );
  }
}

async function historicoDosBens(db, bens, ator, evento, descricao, antes = null, depois = null) {
  for (const b of bens) {
    await Bens.registrar(db, {
      bemId: b.bem_id || b.id, evento, descricao, usuarioId: ator.usuarioId, ip: ator.ip,
      antes: typeof antes === 'function' ? antes(b) : antes,
      depois: typeof depois === 'function' ? depois(b) : depois,
    });
  }
}

async function mudarSituacao(db, bemIds, situacao) {
  await db.query('UPDATE patrimonio_bens SET situacao = $2, atualizado_em = NOW() WHERE id = ANY($1::int[])', [bemIds, situacao]);
}

function exigir(cond, msg) {
  if (!cond) throw new ErroPatrimonio(msg);
}

// ── Solicitação ────────────────────────────────────────────────────────────
// dados: campos do formulário já convertidos (ids inteiros, datas ISO)
async function solicitar(db, ator, tipo, bemIds, dados, arquivosMov = []) {
  exigir(regras.TIPOS_MOV[tipo], 'Tipo de movimentação inválido.');
  const motivo = regras.texto(dados.motivo, 2000);
  exigir(motivo && motivo.length >= 5, 'Explique o motivo da movimentação.');
  const bens = await bensParaMovimentar(db, ator, bemIds, tipo);
  const origem = bens[0].unidade_id;
  const efeitos = { avisos: [], termos: [] };
  const base = { numero: await novoNumero(db), tipo, motivo, unidade_origem_id: origem, solicitado_por: ator.usuarioId };

  if (tipo === 'transferencia') return solicitarTransferencia(db, ator, bens, base, dados, efeitos);
  if (tipo === 'mudanca_interna') return solicitarMudancaInterna(db, ator, bens, base, dados, efeitos);
  if (tipo === 'manutencao' || tipo === 'cessao') return registrarSaida(db, ator, bens, base, dados, efeitos);
  return solicitarBaixa(db, ator, bens, base, dados, efeitos, arquivosMov);
}

async function inserirMov(db, campos) {
  const cols = Object.keys(campos);
  const r = await db.query(
    `INSERT INTO patrimonio_movimentacoes (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
    cols.map(c => campos[c])
  );
  return r.rows[0];
}

async function solicitarTransferencia(db, ator, bens, base, dados, efeitos) {
  const destino = regras.inteiro(dados.unidade_destino_id);
  exigir(destino, 'Escolha a unidade de destino.');
  exigir(destino !== base.unidade_origem_id, 'A unidade de destino é a mesma da origem. Para trocar setor ou responsável, use a mudança na mesma unidade.');
  const un = (await db.query('SELECT id, nome FROM unidades WHERE id = $1 AND ativo = true', [destino])).rows[0];
  exigir(un, 'Unidade de destino não encontrada.');
  const inv = (await db.query("SELECT numero FROM patrimonio_inventarios WHERE unidade_id = $1 AND status = 'aberto'", [destino])).rows[0];
  exigir(!inv, `A unidade de destino está com o inventário ${inv && inv.numero} aberto: transferências bloqueadas até o encerramento.`);
  let setorId = regras.inteiro(dados.setor_destino_id);
  if (!setorId && regras.texto(dados.setor_novo, 120)) setorId = await Bens.garantirSetor(db, destino, dados.setor_novo);
  const responsavelId = regras.inteiro(dados.responsavel_destino_id);
  const centroId = regras.inteiro(dados.centro_custo_destino_id);
  exigir(setorId && responsavelId && centroId, 'Informe o setor, o novo responsável e o centro de custo de destino.');
  await conferirDestino(db, destino, { setorId, responsavelId, centroCustoId: centroId });

  const parceria = bens.some(b => b.origem_recurso !== 'proprio');
  const status = regras.statusInicialTransferencia({
    parceria,
    solicitanteAprovaOrigem: regras.podeAprovarNaUnidade(ator.ctx, base.unidade_origem_id),
    solicitanteEhPatrimonio: regras.podeAceitarParceria(ator.ctx),
  });
  const agora = new Date();
  const mov = await inserirMov(db, {
    ...base, status, unidade_destino_id: destino, setor_destino_id: setorId, responsavel_destino_id: responsavelId,
    centro_custo_destino_id: centroId, exige_aceite_patrimonio: parceria,
    aprovado_por: status !== 'solicitada' ? ator.usuarioId : null,
    aprovado_em: status !== 'solicitada' ? agora : null,
    aprovacao_obs: status !== 'solicitada' ? 'Aprovada na solicitação (o solicitante é gestor da origem ou do Patrimônio).' : null,
    aceite_patrimonio_por: parceria && status === 'em_transito' ? ator.usuarioId : null,
    aceite_patrimonio_em: parceria && status === 'em_transito' ? agora : null,
    aceite_patrimonio_obs: parceria && status === 'em_transito' ? regras.texto(dados.aceite_obs, 1000) : null,
  });
  await inserirItens(db, mov.id, bens);
  await historicoDosBens(db, bens, ator, 'transferencia_solicitada', `${mov.numero}: transferência para ${un.nome} solicitada. Motivo: ${base.motivo}`);
  if (status === 'em_transito') await colocarEmTransito(db, ator, mov, bens, efeitos);
  else await avisosDaEtapa(mov, efeitos);
  return { mov, efeitos };
}

async function colocarEmTransito(db, ator, mov, bens, efeitos) {
  const ids = bens.map(b => b.bem_id || b.id);
  await mudarSituacao(db, ids, 'transito');
  await db.query("UPDATE patrimonio_movimentacoes SET status = 'em_transito', atualizado_em = NOW() WHERE id = $1", [mov.id]);
  await historicoDosBens(db, ids.map(id => ({ id })), ator, 'transferencia_aprovada', `${mov.numero}: aprovada; bem em trânsito até o recebimento no destino.`,
    { situacao: 'ativo' }, { situacao: 'transito' });
  const atual = await buscar(db, mov.id);
  efeitos.termos.push(await Termos.transferencia(db, { mov: atual, bemIds: ids, criadoPor: ator.usuarioId, ip: ator.ip }));
  await avisosDaEtapa(atual, efeitos);
}

async function solicitarMudancaInterna(db, ator, bens, base, dados, efeitos) {
  const un = base.unidade_origem_id;
  let setorId = regras.inteiro(dados.setor_destino_id);
  if (!setorId && regras.texto(dados.setor_novo, 120)) setorId = await Bens.garantirSetor(db, un, dados.setor_novo);
  const responsavelId = regras.inteiro(dados.responsavel_destino_id);
  const centroId = regras.inteiro(dados.centro_custo_destino_id);
  exigir(setorId || responsavelId || centroId, 'Informe o novo setor, o novo responsável ou o novo centro de custo.');
  await conferirDestino(db, un, { setorId, responsavelId, centroCustoId: centroId });
  const mudaAlgo = bens.some(b => (setorId && b.setor_id !== setorId) || (responsavelId && b.responsavel_id !== responsavelId) || (centroId && b.centro_custo_id !== centroId));
  exigir(mudaAlgo, 'Os bens já estão nesse setor, com esse responsável e nesse centro de custo.');
  const aprova = regras.podeAprovarNaUnidade(ator.ctx, un);
  const mov = await inserirMov(db, {
    ...base, status: 'solicitada', unidade_destino_id: un, setor_destino_id: setorId, responsavel_destino_id: responsavelId,
    centro_custo_destino_id: centroId,
  });
  await inserirItens(db, mov.id, bens);
  if (aprova) {
    await concluirMudancaInterna(db, ator, mov, efeitos, 'Registrada e aprovada pelo gestor / Patrimônio.');
  } else {
    await historicoDosBens(db, bens, ator, 'transferencia_solicitada', `${mov.numero}: mudança de setor/responsável solicitada. Motivo: ${base.motivo}`);
    await avisosDaEtapa(mov, efeitos);
  }
  return { mov, efeitos };
}

async function concluirMudancaInterna(db, ator, mov, efeitos, obs) {
  const lista = await itens(db, mov.id);
  const novos = new Map();
  for (const i of lista) {
    const atual = (await db.query('SELECT * FROM patrimonio_bens WHERE id = $1 FOR UPDATE', [i.bem_id])).rows[0];
    const mudancas = {};
    if (mov.setor_destino_id) mudancas.setor_id = mov.setor_destino_id;
    if (mov.responsavel_destino_id) mudancas.responsavel_id = mov.responsavel_destino_id;
    if (mov.centro_custo_destino_id) mudancas.centro_custo_id = mov.centro_custo_destino_id;
    await Bens.atualizarBem(db, atual, mudancas, {
      usuarioId: ator.usuarioId, ip: ator.ip, evento: 'mudanca_interna', descricao: `${mov.numero}: ${mov.motivo}`,
    });
    if (mov.responsavel_destino_id && atual.responsavel_id !== mov.responsavel_destino_id) {
      if (!novos.has(mov.responsavel_destino_id)) novos.set(mov.responsavel_destino_id, []);
      novos.get(mov.responsavel_destino_id).push(i.bem_id);
    }
  }
  await db.query(
    `UPDATE patrimonio_movimentacoes SET status = 'concluida', aprovado_por = $2, aprovado_em = NOW(), aprovacao_obs = $3,
            concluido_em = NOW(), atualizado_em = NOW() WHERE id = $1`,
    [mov.id, ator.usuarioId, obs || null]
  );
  // Troca de responsável exige novo termo de responsabilidade (item 5.3)
  for (const [respId, ids] of novos) {
    const t = await Termos.responsabilidade(db, {
      responsavelId: respId, unidadeId: mov.unidade_origem_id, bemIds: ids, criadoPor: ator.usuarioId, ip: ator.ip,
      movimentacaoId: mov.id, motivo: `Recebimento pela movimentação ${mov.numero}.`,
    });
    if (t) efeitos.termos.push(t);
  }
  efeitos.avisos.push({ para: [mov.solicitado_por], titulo: `${mov.numero} concluída`, mensagem: 'A mudança de setor/responsável foi registrada.', link: `/patrimonio/movimentacoes/${mov.id}` });
}

async function registrarSaida(db, ator, bens, base, dados, efeitos) {
  const tipo = base.tipo;
  const dataSaida = regras.lerData(dados.data_saida, 'Data de saída') || new Date().toISOString().slice(0, 10);
  const previsao = regras.lerData(dados.previsao_retorno, 'Previsão de retorno');
  exigir(previsao, 'Informe a previsão de retorno.');
  exigir(previsao >= dataSaida, 'A previsão de retorno não pode ser antes da saída.');
  const fornecedorId = regras.inteiro(dados.fornecedor_id);
  const terceiro = regras.texto(dados.terceiro, 255);
  if (tipo === 'manutencao') {
    exigir(fornecedorId || terceiro, 'Informe o fornecedor da manutenção (ou quem fará o conserto).');
    if (fornecedorId) exigir((await db.query('SELECT 1 FROM fornecedores WHERE id = $1 AND ativo = true', [fornecedorId])).rows[0], 'Fornecedor não encontrado.');
  } else {
    exigir(terceiro, 'Informe para quem o bem foi cedido (nome e CNPJ/CPF).');
  }
  const custo = regras.lerValor(dados.custo, 'Custo');
  const contratoId = regras.inteiro(dados.contrato_id);
  const mov = await inserirMov(db, {
    ...base, status: 'em_andamento', unidade_destino_id: null, fornecedor_id: fornecedorId, terceiro,
    contrato_id: contratoId, data_saida: dataSaida, previsao_retorno: previsao, custo,
    aprovado_por: ator.usuarioId, aprovado_em: new Date(),
  });
  await inserirItens(db, mov.id, bens);
  const situacao = tipo === 'manutencao' ? 'manutencao' : 'cedido';
  await mudarSituacao(db, bens.map(b => b.id), situacao);
  const para = tipo === 'manutencao' ? (terceiro || (await db.query('SELECT coalesce(nullif(nome_fantasia, \'\'), nullif(razao_social, \'\'), nome) AS n FROM fornecedores WHERE id = $1', [fornecedorId])).rows[0].n) : terceiro;
  await historicoDosBens(db, bens, ator, tipo === 'manutencao' ? 'manutencao_saida' : 'cessao_saida',
    `${mov.numero}: saída para ${para}; retorno previsto em ${regras.lerData(previsao).split('-').reverse().join('/')}. ${base.motivo}`,
    (b) => ({ situacao: b.situacao }), { situacao });
  return { mov, efeitos };
}

async function solicitarBaixa(db, ator, bens, base, dados, efeitos, arquivosMov) {
  const motivoBaixa = regras.lerOpcao(dados.motivo_baixa, regras.MOTIVOS_BAIXA);
  exigir(motivoBaixa, 'Escolha o motivo da baixa.');
  const dataBaixa = regras.lerData(dados.data_baixa, 'Data da baixa') || new Date().toISOString().slice(0, 10);
  exigir(dataBaixa <= new Date().toISOString().slice(0, 10), 'A data da baixa não pode ser futura.');
  const valor = motivoBaixa === 'venda' ? regras.lerValor(dados.valor_baixa, 'Valor da venda') : null;
  if (motivoBaixa === 'venda') exigir(valor != null, 'Informe o valor da venda.');
  const parceria = bens.some(b => b.origem_recurso !== 'proprio');
  const faltam = regras.documentosFaltantesBaixa(motivoBaixa, arquivosMov.map(a => a.tipo), parceria);
  exigir(!faltam.length, `Anexe: ${faltam.join('; ')}.${parceria ? ' Bem de parceria só pode ser baixado com a autorização do órgão concedente.' : ''}`);
  const mov = await inserirMov(db, { ...base, status: 'solicitada', motivo_baixa: motivoBaixa, data_baixa: dataBaixa, valor_baixa: valor });
  await inserirItens(db, mov.id, bens);
  await historicoDosBens(db, bens, ator, 'baixa_solicitada', `${mov.numero}: baixa solicitada (${regras.MOTIVOS_BAIXA[motivoBaixa]}). ${base.motivo}`);
  await avisosDaEtapa(mov, efeitos);
  return { mov, efeitos };
}

// ── Decisões ───────────────────────────────────────────────────────────────
// Quem decide cada etapa
function quemDecide(ctx, mov) {
  if (mov.status === 'solicitada' && mov.tipo === 'baixa') return regras.podeAprovarBaixa(ctx);
  if (mov.status === 'solicitada') return regras.podeAprovarNaUnidade(ctx, mov.unidade_origem_id);
  if (mov.status === 'aguardando_patrimonio') return regras.podeAceitarParceria(ctx);
  return false;
}

function podeReceber(ctx, mov) {
  return mov.status === 'em_transito' && regras.podeAprovarNaUnidade(ctx, mov.unidade_destino_id);
}

function podeRegistrarRetorno(ctx, mov) {
  return mov.status === 'em_andamento' && regras.podeAprovarNaUnidade(ctx, mov.unidade_origem_id);
}

function podeCancelar(ctx, mov) {
  return ['solicitada', 'aguardando_patrimonio'].includes(mov.status)
    && (mov.solicitado_por === ctx.userId || regras.podeCadastrar(ctx));
}

async function aprovar(db, ator, movId, obs) {
  const mov = await buscar(db, movId, { travar: true });
  exigir(mov, 'Movimentação não encontrada.');
  exigir(quemDecide(ator.ctx, mov), 'Você não pode aprovar esta etapa.');
  const efeitos = { avisos: [], termos: [] };
  const texto = regras.texto(obs, 1000);

  if (mov.tipo === 'baixa') {
    await concluirBaixa(db, ator, mov, efeitos, texto);
    return { mov, efeitos };
  }
  if (mov.tipo === 'mudanca_interna') {
    await concluirMudancaInterna(db, ator, mov, efeitos, texto);
    return { mov, efeitos };
  }
  // Transferência
  const inv = (await db.query("SELECT numero FROM patrimonio_inventarios WHERE status = 'aberto' AND unidade_id = ANY($1::int[])", [[mov.unidade_origem_id, mov.unidade_destino_id]])).rows[0];
  exigir(!inv, `Há inventário aberto (${inv && inv.numero}) na origem ou no destino: transferências bloqueadas até o encerramento.`);
  const lista = await itens(db, mov.id);
  if (mov.status === 'solicitada') {
    await db.query('UPDATE patrimonio_movimentacoes SET aprovado_por = $2, aprovado_em = NOW(), aprovacao_obs = $3, atualizado_em = NOW() WHERE id = $1', [mov.id, ator.usuarioId, texto]);
    if (mov.exige_aceite_patrimonio && !regras.podeAceitarParceria(ator.ctx)) {
      await db.query("UPDATE patrimonio_movimentacoes SET status = 'aguardando_patrimonio' WHERE id = $1", [mov.id]);
      await avisosDaEtapa({ ...mov, status: 'aguardando_patrimonio' }, efeitos);
      return { mov, efeitos };
    }
    if (mov.exige_aceite_patrimonio) {
      await db.query('UPDATE patrimonio_movimentacoes SET aceite_patrimonio_por = $2, aceite_patrimonio_em = NOW(), aceite_patrimonio_obs = $3 WHERE id = $1', [mov.id, ator.usuarioId, texto]);
    }
  } else {
    await db.query('UPDATE patrimonio_movimentacoes SET aceite_patrimonio_por = $2, aceite_patrimonio_em = NOW(), aceite_patrimonio_obs = $3, atualizado_em = NOW() WHERE id = $1', [mov.id, ator.usuarioId, texto]);
  }
  await colocarEmTransito(db, ator, await buscar(db, mov.id), lista, efeitos);
  return { mov, efeitos };
}

async function reprovar(db, ator, movId, motivo) {
  const mov = await buscar(db, movId, { travar: true });
  exigir(mov, 'Movimentação não encontrada.');
  exigir(quemDecide(ator.ctx, mov), 'Você não pode decidir esta etapa.');
  const m = regras.texto(motivo, 1000);
  exigir(m && m.length >= 5, 'Explique o motivo da reprovação.');
  await db.query(
    `UPDATE patrimonio_movimentacoes SET status = 'reprovada', reprovado_por = $2, reprovado_em = NOW(), reprovacao_motivo = $3,
            concluido_em = NOW(), atualizado_em = NOW() WHERE id = $1`,
    [mov.id, ator.usuarioId, m]
  );
  const lista = await itens(db, mov.id);
  await historicoDosBens(db, lista, ator, 'movimentacao_reprovada', `${mov.numero} (${regras.TIPOS_MOV[mov.tipo]}) reprovada: ${m}`);
  const efeitos = { avisos: [{ para: [mov.solicitado_por], titulo: `${mov.numero} reprovada`, mensagem: `${regras.TIPOS_MOV[mov.tipo]} reprovada: ${m}`, link: `/patrimonio/movimentacoes/${mov.id}` }], termos: [] };
  return { mov, efeitos };
}

async function cancelar(db, ator, movId) {
  const mov = await buscar(db, movId, { travar: true });
  exigir(mov, 'Movimentação não encontrada.');
  exigir(podeCancelar(ator.ctx, mov), 'Só quem pediu (ou o Patrimônio) cancela, e só antes da aprovação.');
  await db.query(
    `UPDATE patrimonio_movimentacoes SET status = 'cancelada', cancelado_por = $2, cancelado_em = NOW(), concluido_em = NOW(), atualizado_em = NOW() WHERE id = $1`,
    [mov.id, ator.usuarioId]
  );
  const lista = await itens(db, mov.id);
  await historicoDosBens(db, lista, ator, 'movimentacao_cancelada', `${mov.numero} (${regras.TIPOS_MOV[mov.tipo]}) cancelada pelo solicitante.`);
  return { mov, efeitos: { avisos: [], termos: [] } };
}

// Recebimento no destino: atualiza unidade, setor, responsável e centro de
// custo (o gestor do destino pode ajustar setor, responsável e centro de custo)
async function receber(db, ator, movId, ajustes = {}) {
  const mov = await buscar(db, movId, { travar: true });
  exigir(mov, 'Movimentação não encontrada.');
  exigir(podeReceber(ator.ctx, mov), 'Só o gestor da unidade de destino (ou o Patrimônio) confirma o recebimento.');
  let setorId = regras.inteiro(ajustes.setor_id) || mov.setor_destino_id;
  if (ajustes.setor_novo && regras.texto(ajustes.setor_novo, 120)) setorId = await Bens.garantirSetor(db, mov.unidade_destino_id, ajustes.setor_novo);
  const responsavelId = regras.inteiro(ajustes.responsavel_id) || mov.responsavel_destino_id;
  const centroId = regras.inteiro(ajustes.centro_custo_id) || mov.centro_custo_destino_id;
  await conferirDestino(db, mov.unidade_destino_id, { setorId, responsavelId, centroCustoId: centroId });

  const lista = await itens(db, mov.id);
  const efeitos = { avisos: [], termos: [] };
  for (const i of lista) {
    const atual = (await db.query('SELECT * FROM patrimonio_bens WHERE id = $1 FOR UPDATE', [i.bem_id])).rows[0];
    // Conta contábil é do plano da unidade: procura a de mesmo código no destino
    let conta = null;
    if (atual.conta_contabil_id) {
      const c = (await db.query(
        `SELECT d.id FROM contas_contabeis o JOIN contas_contabeis d ON d.codigo = o.codigo AND d.unidade_id = $2 AND d.ativo = true
          WHERE o.id = $1`, [atual.conta_contabil_id, mov.unidade_destino_id]
      )).rows[0];
      conta = c ? c.id : null;
    }
    await Bens.atualizarBem(db, atual, {
      unidade_id: mov.unidade_destino_id, setor_id: setorId, responsavel_id: responsavelId, centro_custo_id: centroId,
      situacao: i.situacao_anterior === 'transito' ? 'ativo' : i.situacao_anterior, conta_contabil_id: conta,
    }, { usuarioId: ator.usuarioId, ip: ator.ip, evento: 'transferencia_recebida', descricao: `${mov.numero}: recebido em ${mov.unidade_destino_nome}.` });
  }
  await db.query(
    `UPDATE patrimonio_movimentacoes SET status = 'concluida', recebido_por = $2, recebido_em = NOW(), concluido_em = NOW(),
            setor_destino_id = $3, responsavel_destino_id = $4, centro_custo_destino_id = $5, atualizado_em = NOW() WHERE id = $1`,
    [mov.id, ator.usuarioId, setorId, responsavelId, centroId]
  );
  // Novo responsável assina o termo de responsabilidade dos bens recebidos
  const t = await Termos.responsabilidade(db, {
    responsavelId, unidadeId: mov.unidade_destino_id, bemIds: lista.map(i => i.bem_id), criadoPor: ator.usuarioId, ip: ator.ip,
    movimentacaoId: mov.id, motivo: `Recebimento pela transferência ${mov.numero}, vinda de ${mov.unidade_origem_nome}.`,
  });
  if (t) efeitos.termos.push(t);
  efeitos.avisos.push({ para: [mov.solicitado_por, mov.aprovado_por], titulo: `${mov.numero} recebida`, mensagem: `${mov.unidade_destino_nome} confirmou o recebimento dos bens.`, link: `/patrimonio/movimentacoes/${mov.id}` });
  return { mov, efeitos };
}

// Recusa no recebimento: bens voltam à origem, com justificativa obrigatória
async function recusar(db, ator, movId, motivo) {
  const mov = await buscar(db, movId, { travar: true });
  exigir(mov, 'Movimentação não encontrada.');
  exigir(podeReceber(ator.ctx, mov), 'Só o gestor da unidade de destino (ou o Patrimônio) pode recusar o recebimento.');
  const m = regras.texto(motivo, 1000);
  exigir(m && m.length >= 5, 'Explique por que o recebimento foi recusado.');
  const lista = await itens(db, mov.id);
  for (const i of lista) {
    await db.query('UPDATE patrimonio_bens SET situacao = $2, atualizado_em = NOW() WHERE id = $1', [i.bem_id, i.situacao_anterior]);
  }
  await historicoDosBens(db, lista, ator, 'transferencia_recusada', `${mov.numero}: recebimento recusado em ${mov.unidade_destino_nome}: ${m}. O bem volta para ${mov.unidade_origem_nome}.`,
    { situacao: 'transito' }, (i) => ({ situacao: i.situacao_anterior }));
  await db.query(
    `UPDATE patrimonio_movimentacoes SET status = 'recusada', recebido_por = $2, recebido_em = NOW(), recusa_motivo = $3,
            concluido_em = NOW(), atualizado_em = NOW() WHERE id = $1`,
    [mov.id, ator.usuarioId, m]
  );
  const gestoresOrigem = await require('./avisos').gestoresDaUnidade(mov.unidade_origem_id);
  return {
    mov,
    efeitos: { avisos: [{ para: [mov.solicitado_por, ...gestoresOrigem], titulo: `${mov.numero} recusada no destino`, mensagem: `${mov.unidade_destino_nome} recusou o recebimento: ${m}. Os bens voltam para ${mov.unidade_origem_nome}.`, link: `/patrimonio/movimentacoes/${mov.id}` }], termos: [] },
  };
}

// Retorno da manutenção / cessão: bem volta a "ativo"
async function registrarRetorno(db, ator, movId, dados) {
  const mov = await buscar(db, movId, { travar: true });
  exigir(mov, 'Movimentação não encontrada.');
  exigir(podeRegistrarRetorno(ator.ctx, mov), 'Só o gestor da unidade (ou o Patrimônio) registra o retorno.');
  const data = regras.lerData(dados.data_retorno, 'Data de retorno') || new Date().toISOString().slice(0, 10);
  exigir(!mov.data_saida_iso || data >= mov.data_saida_iso, 'A data de retorno não pode ser antes da saída.');
  exigir(data <= new Date().toISOString().slice(0, 10), 'A data de retorno não pode ser futura.');
  const custo = dados.custo === '' || dados.custo == null ? (mov.custo == null ? null : Number(mov.custo)) : regras.lerValor(dados.custo, 'Custo');
  const obs = regras.texto(dados.retorno_obs, 1000);
  const lista = await itens(db, mov.id);
  for (const i of lista) {
    const estado = regras.lerOpcao((dados.estado || {})[i.bem_id] || dados[`estado_${i.bem_id}`], regras.ESTADOS);
    const atual = (await db.query('SELECT * FROM patrimonio_bens WHERE id = $1 FOR UPDATE', [i.bem_id])).rows[0];
    const mud = { situacao: 'ativo' };
    if (estado) { mud.estado_conservacao = estado; await db.query('UPDATE patrimonio_movimentacao_itens SET estado_retorno = $2 WHERE id = $1', [i.id, estado]); }
    await Bens.atualizarBem(db, atual, mud, {
      usuarioId: ator.usuarioId, ip: ator.ip, evento: mov.tipo === 'manutencao' ? 'manutencao_retorno' : 'cessao_retorno',
      descricao: `${mov.numero}: retorno em ${data.split('-').reverse().join('/')}${custo != null ? ` · custo ${Number(custo).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}` : ''}${obs ? ` · ${obs}` : ''}`,
    });
  }
  await db.query(
    `UPDATE patrimonio_movimentacoes SET status = 'concluida', data_retorno = $2, custo = $3, retorno_obs = $4, recebido_por = $5,
            recebido_em = NOW(), concluido_em = NOW(), atualizado_em = NOW() WHERE id = $1`,
    [mov.id, data, custo, obs, ator.usuarioId]
  );
  return { mov, efeitos: { avisos: [], termos: [] } };
}

async function concluirBaixa(db, ator, mov, efeitos, obs) {
  const lista = await itens(db, mov.id);
  const anexos = (await arquivos(db, mov.id)).map(a => a.tipo);
  const parceria = lista.some(i => i.origem_recurso !== 'proprio');
  const faltam = regras.documentosFaltantesBaixa(mov.motivo_baixa, anexos, parceria);
  exigir(!faltam.length, `A baixa não pode ser aprovada sem: ${faltam.join('; ')}.`);
  for (const i of lista) {
    const atual = (await db.query('SELECT * FROM patrimonio_bens WHERE id = $1 FOR UPDATE', [i.bem_id])).rows[0];
    exigir(['ativo', 'nao_localizado'].includes(atual.situacao), `${atual.plaqueta} mudou de situação depois do pedido (${regras.SITUACOES[atual.situacao]}).`);
    await db.query("UPDATE patrimonio_bens SET situacao = 'baixado', baixado_em = $2, atualizado_em = NOW() WHERE id = $1", [i.bem_id, mov.data_baixa_iso]);
    await Bens.registrar(db, {
      bemId: i.bem_id, evento: 'baixa', usuarioId: ator.usuarioId, ip: ator.ip,
      descricao: `${mov.numero}: baixa aprovada (${regras.MOTIVOS_BAIXA[mov.motivo_baixa]}) com data de ${mov.data_baixa_iso.split('-').reverse().join('/')}.${obs ? ` ${obs}` : ''}`,
      antes: { situacao: atual.situacao }, depois: { situacao: 'baixado' },
    });
  }
  await db.query(
    `UPDATE patrimonio_movimentacoes SET status = 'concluida', aprovado_por = $2, aprovado_em = NOW(), aprovacao_obs = $3,
            concluido_em = NOW(), atualizado_em = NOW() WHERE id = $1`,
    [mov.id, ator.usuarioId, obs]
  );
  const atual = await buscar(db, mov.id);
  efeitos.termos.push(await Termos.baixa(db, { mov: atual, bemIds: lista.map(i => i.bem_id), criadoPor: ator.usuarioId, ip: ator.ip }));
  efeitos.avisos.push({ para: [mov.solicitado_por], titulo: `${mov.numero}: baixa aprovada`, mensagem: 'A Diretoria aprovou a baixa. Assine o termo de baixa.', link: `/patrimonio/movimentacoes/${mov.id}` });
}

// Quem precisa agir na etapa atual (aviso)
async function avisosDaEtapa(mov, efeitos) {
  const Avisos = require('./avisos');
  const link = `/patrimonio/movimentacoes/${mov.id}`;
  if (mov.status === 'solicitada' && mov.tipo === 'baixa') {
    efeitos.avisos.push({ para: await Avisos.aprovadoresDeBaixa(), titulo: `Baixa para aprovar: ${mov.numero}`, mensagem: `Pedido de baixa (${regras.MOTIVOS_BAIXA[mov.motivo_baixa]}) aguardando a aprovação da Diretoria.`, link });
  } else if (mov.status === 'solicitada') {
    const para = [...await Avisos.gestoresDaUnidade(mov.unidade_origem_id), ...await Avisos.usuariosComPapel('patrimonio')];
    efeitos.avisos.push({ para, titulo: `${regras.TIPOS_MOV[mov.tipo]} para aprovar: ${mov.numero}`, mensagem: `Pedido aguardando aprovação. Motivo: ${mov.motivo}`, link });
  } else if (mov.status === 'aguardando_patrimonio') {
    efeitos.avisos.push({ para: await Avisos.usuariosComPapel('patrimonio'), titulo: `Bem de parceria: aceite do Patrimônio (${mov.numero})`, mensagem: 'Confira se o destino é compatível com o instrumento da parceria.', link });
  } else if (mov.status === 'em_transito') {
    const para = await Avisos.gestoresDaUnidade(mov.unidade_destino_id);
    efeitos.avisos.push({ para: [...para, mov.responsavel_destino_id], titulo: `Bens a caminho: ${mov.numero}`, mensagem: `Transferência de ${mov.unidade_origem_nome || 'outra unidade'} em trânsito. Confirme o recebimento quando os bens chegarem.`, link });
    if (mov.solicitado_por) efeitos.avisos.push({ para: [mov.solicitado_por], titulo: `${mov.numero} aprovada`, mensagem: 'A transferência foi aprovada e os bens estão em trânsito.', link });
  }
}

// ── Anexos da movimentação (baixa) ─────────────────────────────────────────
async function gravarArquivos(db, movId, lista, usuarioId) {
  for (const a of lista) {
    await db.query(
      `INSERT INTO patrimonio_movimentacao_arquivos (movimentacao_id, tipo, nome_original, caminho, tamanho, criado_por)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [movId, a.tipo, String(a.nome || 'arquivo').slice(0, 255), a.caminho, a.tamanho || null, usuarioId]
    );
  }
}

// ── Pendências de quem está logado (Minhas Tarefas e painel) ───────────────
async function pendenciasDoUsuario(db, ctx) {
  const gestor = [...ctx.unidadesGestor];
  const patrimonio = regras.podeCadastrar(ctx);
  const diretoria = regras.podeAprovarBaixa(ctx);
  const r = await db.query(
    `SELECT m.id, m.numero, m.tipo, m.status, m.motivo, m.solicitado_em, m.previsao_retorno, m.motivo_baixa,
            uo.nome AS unidade_origem_nome, ud.nome AS unidade_destino_nome, so.nome AS solicitado_por_nome,
            (SELECT COUNT(*)::int FROM patrimonio_movimentacao_itens i WHERE i.movimentacao_id = m.id) AS total_bens,
            CASE
              WHEN m.status = 'solicitada' AND m.tipo = 'baixa' THEN 'aprovar_baixa'
              WHEN m.status = 'solicitada' THEN 'aprovar'
              WHEN m.status = 'aguardando_patrimonio' THEN 'aceite'
              WHEN m.status = 'em_transito' THEN 'receber'
              ELSE 'retorno'
            END AS acao
       FROM patrimonio_movimentacoes m
       JOIN unidades uo ON uo.id = m.unidade_origem_id
       LEFT JOIN unidades ud ON ud.id = m.unidade_destino_id
       JOIN usuarios so ON so.id = m.solicitado_por
      WHERE (m.status = 'solicitada' AND m.tipo = 'baixa' AND $3)
         OR (m.status = 'solicitada' AND m.tipo <> 'baixa' AND ($2 OR m.unidade_origem_id = ANY($1::int[])))
         OR (m.status = 'aguardando_patrimonio' AND $2)
         OR (m.status = 'em_transito' AND ($2 OR m.unidade_destino_id = ANY($1::int[])))
         OR (m.status = 'em_andamento' AND m.previsao_retorno < CURRENT_DATE AND ($2 OR m.unidade_origem_id = ANY($1::int[])))
      ORDER BY m.solicitado_em
      LIMIT 100`,
    [gestor, patrimonio, diretoria]
  );
  return r.rows;
}

module.exports = {
  buscar,
  buscarPorNumero,
  itens,
  arquivos,
  listar,
  doBem,
  podeVer,
  filtroVisibilidade,
  solicitar,
  aprovar,
  reprovar,
  cancelar,
  receber,
  recusar,
  registrarRetorno,
  gravarArquivos,
  pendenciasDoUsuario,
  quemDecide,
  podeReceber,
  podeRegistrarRetorno,
  podeCancelar,
};
