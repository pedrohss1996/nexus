// Patrimônio: inventário (fase 3)
//
// O setor de Patrimônio abre o inventário da unidade e designa a comissão
// (mínimo 2 pessoas). Na abertura o sistema fotografa os bens da unidade;
// a comissão confere cada um pelo QR code (ou digitando a plaqueta), com setor
// e estado encontrados e foto, se precisar. Bens achados que não estão no
// sistema entram como "sem registro". Enquanto o inventário está aberto, as
// transferências da unidade ficam bloqueadas.
//
// No encerramento: bens não conferidos passam a "não localizado" (pendência
// de apuração); os não localizados que foram achados voltam a "ativo"; o
// estado de conservação encontrado é gravado; e o relatório vai para a
// assinatura da comissão e do gestor da unidade.

const regras = require('./regras');
const Bens = require('./bens');
const Termos = require('./termos');

const { ErroPatrimonio } = regras;

function exigir(cond, msg) {
  if (!cond) throw new ErroPatrimonio(msg);
}

const SELECT_INV = `
  SELECT i.*, u.nome AS unidade_nome, g.nome AS gestor_nome, ab.nome AS aberto_por_nome, en.nome AS encerrado_por_nome,
         to_char(i.data_referencia, 'YYYY-MM-DD') AS data_referencia_iso,
         (SELECT COUNT(*)::int FROM patrimonio_inventario_itens x WHERE x.inventario_id = i.id) AS total_itens,
         (SELECT COUNT(*)::int FROM patrimonio_inventario_itens x WHERE x.inventario_id = i.id AND x.conferido_em IS NOT NULL) AS conferidos,
         (SELECT COUNT(*)::int FROM patrimonio_inventario_achados x WHERE x.inventario_id = i.id) AS achados
    FROM patrimonio_inventarios i
    JOIN unidades u ON u.id = i.unidade_id
    JOIN usuarios g ON g.id = i.gestor_id
    JOIN usuarios ab ON ab.id = i.aberto_por
    LEFT JOIN usuarios en ON en.id = i.encerrado_por`;

async function buscar(db, id, { travar = false } = {}) {
  if (travar) {
    const t = await db.query('SELECT id FROM patrimonio_inventarios WHERE id = $1 FOR UPDATE', [id]);
    if (!t.rows[0]) return null;
  }
  return (await db.query(`${SELECT_INV} WHERE i.id = $1`, [id])).rows[0] || null;
}

async function comissao(db, invId) {
  const r = await db.query(
    `SELECT u.id, u.nome FROM patrimonio_inventario_comissao c JOIN usuarios u ON u.id = c.usuario_id
      WHERE c.inventario_id = $1 ORDER BY u.nome`,
    [invId]
  );
  return r.rows;
}

async function ehComissao(db, invId, usuarioId) {
  const r = await db.query('SELECT 1 FROM patrimonio_inventario_comissao WHERE inventario_id = $1 AND usuario_id = $2', [invId, usuarioId]);
  return r.rows.length > 0;
}

// Quem vê o inventário: quem vê tudo, gestor da unidade, comissão
async function podeVer(db, ctx, inv) {
  if (!inv) return false;
  if (ctx.verTudo || regras.ehGestorDa(ctx, inv.unidade_id) || inv.gestor_id === ctx.userId) return true;
  return ehComissao(db, inv.id, ctx.userId);
}

async function listar(db, ctx, { unidadeId = null, status = null } = {}) {
  const where = ['1=1'];
  const valores = [];
  const p = (v) => { valores.push(v); return `$${valores.length}`; };
  if (!ctx.verTudo) {
    const u = p([...ctx.unidadesGestor]);
    const me = p(ctx.userId);
    where.push(`(i.unidade_id = ANY(${u}::int[]) OR i.gestor_id = ${me} OR EXISTS (SELECT 1 FROM patrimonio_inventario_comissao c WHERE c.inventario_id = i.id AND c.usuario_id = ${me}))`);
  }
  if (unidadeId) where.push(`i.unidade_id = ${p(unidadeId)}`);
  if (status && ['aberto', 'encerrado', 'cancelado'].includes(status)) where.push(`i.status = ${p(status)}`);
  const r = await db.query(`${SELECT_INV} WHERE ${where.join(' AND ')} ORDER BY (i.status = 'aberto') DESC, i.aberto_em DESC LIMIT 200`, valores);
  return r.rows;
}

// Inventários abertos em que a pessoa está na comissão
async function abertosDaComissao(db, usuarioId) {
  const r = await db.query(
    `${SELECT_INV} WHERE i.status = 'aberto' AND EXISTS (SELECT 1 FROM patrimonio_inventario_comissao c WHERE c.inventario_id = i.id AND c.usuario_id = $1)
      ORDER BY i.aberto_em`,
    [usuarioId]
  );
  return r.rows;
}

// Inventário aberto da unidade em que a pessoa confere (botão da ficha no celular)
async function abertoParaConferir(db, unidadeId, usuarioId) {
  const r = await db.query(
    `SELECT i.id, i.numero FROM patrimonio_inventarios i
      WHERE i.unidade_id = $1 AND i.status = 'aberto'
        AND EXISTS (SELECT 1 FROM patrimonio_inventario_comissao c WHERE c.inventario_id = i.id AND c.usuario_id = $2)`,
    [unidadeId, usuarioId]
  );
  return r.rows[0] || null;
}

async function itens(db, invId, { filtro = 'todos', busca = '' } = {}) {
  const where = ['x.inventario_id = $1'];
  const valores = [invId];
  if (filtro === 'pendentes') where.push('x.conferido_em IS NULL');
  if (filtro === 'conferidos') where.push('x.conferido_em IS NOT NULL');
  if (filtro === 'diferentes') where.push('x.conferido_em IS NOT NULL AND (x.setor_encontrado_id <> x.setor_esperado_id OR x.estado_encontrado <> x.estado_esperado)');
  if (busca) { valores.push(`%${busca}%`); where.push(`(b.plaqueta ILIKE $2 OR b.descricao ILIKE $2 OR b.plaqueta_anterior ILIKE $2)`); }
  const r = await db.query(
    `SELECT x.*, b.plaqueta, b.descricao, b.situacao, b.marca, b.modelo, b.plaqueta_anterior,
            se.nome AS setor_esperado_nome, sf.nome AS setor_encontrado_nome, re.nome AS responsavel_esperado_nome,
            cp.nome AS conferido_por_nome
       FROM patrimonio_inventario_itens x
       JOIN patrimonio_bens b ON b.id = x.bem_id
       JOIN patrimonio_setores se ON se.id = x.setor_esperado_id
       LEFT JOIN patrimonio_setores sf ON sf.id = x.setor_encontrado_id
       JOIN usuarios re ON re.id = x.responsavel_esperado_id
       LEFT JOIN usuarios cp ON cp.id = x.conferido_por
      WHERE ${where.join(' AND ')}
      ORDER BY se.nome, b.plaqueta`,
    valores
  );
  return r.rows;
}

async function achados(db, invId) {
  const r = await db.query(
    `SELECT a.*, s.nome AS setor_nome, b.plaqueta, ub.nome AS unidade_do_bem, rg.nome AS registrado_por_nome, bc.plaqueta AS plaqueta_cadastrada
       FROM patrimonio_inventario_achados a
       LEFT JOIN patrimonio_setores s ON s.id = a.setor_id
       LEFT JOIN patrimonio_bens b ON b.id = a.bem_id
       LEFT JOIN unidades ub ON ub.id = b.unidade_id
       LEFT JOIN usuarios rg ON rg.id = a.registrado_por
       LEFT JOIN patrimonio_bens bc ON bc.id = a.bem_cadastrado_id
      WHERE a.inventario_id = $1 ORDER BY a.registrado_em`,
    [invId]
  );
  return r.rows;
}

// ── Abertura ───────────────────────────────────────────────────────────────
async function abrir(db, ator, dados) {
  exigir(regras.podeGerenciarInventario(ator.ctx), 'Só o setor de Patrimônio abre inventários.');
  const unidadeId = regras.inteiro(dados.unidade_id);
  exigir(unidadeId, 'Escolha a unidade.');
  const un = (await db.query('SELECT id, nome FROM unidades WHERE id = $1 AND ativo = true', [unidadeId])).rows[0];
  exigir(un, 'Unidade não encontrada.');
  const aberto = (await db.query("SELECT numero FROM patrimonio_inventarios WHERE unidade_id = $1 AND status = 'aberto'", [unidadeId])).rows[0];
  exigir(!aberto, `A unidade já tem o inventário ${aberto && aberto.numero} aberto.`);
  const dataRef = regras.lerData(dados.data_referencia, 'Data de referência');
  exigir(dataRef, 'Informe a data de referência (em geral, 31/12).');
  let lista = dados.comissao || [];
  if (!Array.isArray(lista)) lista = [lista];
  const membros = [...new Set(lista.map(regras.inteiro).filter(Boolean))];
  exigir(membros.length >= 2, 'A comissão precisa de pelo menos 2 pessoas.');
  const gestorId = regras.inteiro(dados.gestor_id);
  exigir(gestorId, 'Escolha o gestor da unidade que assina o relatório.');
  const comAcesso = await Bens.responsaveisIds(unidadeId, db);
  exigir(membros.every(id => comAcesso.has(id)), 'Todos da comissão precisam ter acesso à unidade.');
  exigir(comAcesso.has(gestorId), 'O gestor escolhido não tem acesso à unidade.');

  const n = (await db.query("SELECT nextval('patrimonio_inventario_seq') AS n")).rows[0].n;
  const numero = `INV-${String(n).padStart(6, '0')}`;
  const inv = (await db.query(
    `INSERT INTO patrimonio_inventarios (numero, unidade_id, data_referencia, gestor_id, observacoes, aberto_por)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [numero, unidadeId, dataRef, gestorId, regras.texto(dados.observacoes, 2000), ator.usuarioId]
  )).rows[0];
  for (const id of membros) {
    await db.query('INSERT INTO patrimonio_inventario_comissao (inventario_id, usuario_id) VALUES ($1, $2)', [inv.id, id]);
  }
  // Fotografia dos bens da unidade (em trânsito não estão fisicamente aqui)
  const snap = await db.query(
    `INSERT INTO patrimonio_inventario_itens (inventario_id, bem_id, setor_esperado_id, responsavel_esperado_id, situacao_esperada, estado_esperado)
     SELECT $1, b.id, b.setor_id, b.responsavel_id, b.situacao, b.estado_conservacao
       FROM patrimonio_bens b
      WHERE b.unidade_id = $2 AND b.situacao NOT IN ('baixado', 'cancelado', 'transito')`,
    [inv.id, unidadeId]
  );
  await Bens.registrarLog(db, {
    acao: 'inventario_aberto', descricao: `${numero} aberto em ${un.nome} com ${snap.rowCount} bens`,
    dados: { inventario_id: inv.id, unidade_id: unidadeId, comissao: membros, gestor_id: gestorId, data_referencia: dataRef },
    usuarioId: ator.usuarioId, ip: ator.ip,
  });
  const avisos = [{
    para: [...membros, gestorId],
    titulo: `Inventário aberto: ${numero}`,
    mensagem: `Inventário de ${un.nome} (referência ${dataRef.split('-').reverse().join('/')}). ${snap.rowCount} bens a conferir. Leia o QR code de cada bem pelo celular ou digite a plaqueta. Transferências da unidade ficam bloqueadas até o encerramento.`,
    link: `/patrimonio/inventarios/${inv.id}`,
  }];
  return { inv, avisos };
}

// ── Conferência ────────────────────────────────────────────────────────────
async function exigirConferente(db, ator, invId) {
  const inv = await buscar(db, invId);
  exigir(inv, 'Inventário não encontrado.');
  exigir(inv.status === 'aberto', `O inventário ${inv.numero} já foi ${inv.status === 'encerrado' ? 'encerrado' : 'cancelado'}.`);
  exigir(await ehComissao(db, inv.id, ator.usuarioId), 'Só a comissão designada confere os bens do inventário.');
  return inv;
}

// Localiza o bem pela plaqueta (ou plaqueta anterior) digitada / lida
async function acharBem(db, texto) {
  const t = String(texto || '').trim();
  if (!t) return null;
  // QR code traz a URL da ficha: fica com o último pedaço
  const m = /\/patrimonio\/bens\/([^/?#\s]+)/i.exec(t);
  const plaq = regras.normalizarPlaqueta(m ? decodeURIComponent(m[1]) : t);
  const r = await db.query(
    `SELECT b.id, b.plaqueta, b.descricao, b.unidade_id, b.setor_id, b.situacao, b.estado_conservacao, u.nome AS unidade_nome
       FROM patrimonio_bens b JOIN unidades u ON u.id = b.unidade_id
      WHERE b.plaqueta = $1 OR upper(b.plaqueta_anterior) = $1
      ORDER BY (b.plaqueta = $1) DESC LIMIT 1`,
    [plaq]
  );
  return r.rows[0] || null;
}

// Confere um bem. Devolve { resultado: 'conferido'|'fora'|'nao_encontrado', bem, item }
async function conferir(db, ator, invId, dados) {
  const inv = await exigirConferente(db, ator, invId);
  const bem = dados.bem_id
    ? (await db.query('SELECT b.id, b.plaqueta, b.descricao, b.unidade_id, b.setor_id, b.situacao, b.estado_conservacao, u.nome AS unidade_nome FROM patrimonio_bens b JOIN unidades u ON u.id = b.unidade_id WHERE b.id = $1', [regras.inteiro(dados.bem_id)])).rows[0]
    : await acharBem(db, dados.plaqueta);
  if (!bem) return { resultado: 'nao_encontrado', inv };
  const item = (await db.query('SELECT * FROM patrimonio_inventario_itens WHERE inventario_id = $1 AND bem_id = $2 FOR UPDATE', [inv.id, bem.id])).rows[0];
  if (!item) return { resultado: 'fora', inv, bem };

  const setorId = regras.inteiro(dados.setor_id) || item.setor_encontrado_id || item.setor_esperado_id;
  const setorOk = (await db.query('SELECT 1 FROM patrimonio_setores WHERE id = $1 AND unidade_id = $2', [setorId, inv.unidade_id])).rows[0];
  exigir(setorOk, 'O setor informado não é desta unidade.');
  const estado = regras.lerOpcao(dados.estado, regras.ESTADOS) || item.estado_encontrado || item.estado_esperado;
  const modo = dados.modo === 'qr' ? 'qr' : 'digitado';
  await db.query(
    `UPDATE patrimonio_inventario_itens SET conferido_em = NOW(), conferido_por = $2, modo = $3, setor_encontrado_id = $4,
            estado_encontrado = $5, observacao = coalesce($6, observacao), foto_caminho = coalesce($7, foto_caminho)
      WHERE id = $1`,
    [item.id, ator.usuarioId, modo, setorId, estado, regras.texto(dados.observacao, 1000), dados.foto_caminho || null]
  );
  if (!item.conferido_em) {
    await Bens.registrar(db, {
      bemId: bem.id, evento: 'inventario_conferido', usuarioId: ator.usuarioId, ip: ator.ip,
      descricao: `${inv.numero}: conferido${modo === 'qr' ? ' pelo QR code' : ' (plaqueta digitada)'}${setorId !== item.setor_esperado_id ? ' em outro setor' : ''}.`,
    });
  }
  return { resultado: 'conferido', inv, bem, item: { ...item, setor_encontrado_id: setorId, estado_encontrado: estado }, jaConferido: !!item.conferido_em };
}

// Desfaz a conferência de um item (leitura errada)
async function desfazerConferencia(db, ator, invId, itemId) {
  const inv = await exigirConferente(db, ator, invId);
  await db.query(
    `UPDATE patrimonio_inventario_itens SET conferido_em = NULL, conferido_por = NULL, modo = NULL, setor_encontrado_id = NULL,
            estado_encontrado = NULL WHERE id = $1 AND inventario_id = $2`,
    [regras.inteiro(itemId), inv.id]
  );
  return inv;
}

async function registrarAchado(db, ator, invId, dados) {
  const inv = await exigirConferente(db, ator, invId);
  const tipo = dados.tipo === 'outra_unidade' ? 'outra_unidade' : 'sem_registro';
  let bemId = null;
  let descricao = regras.texto(dados.descricao, 255);
  if (tipo === 'outra_unidade') {
    const bem = dados.bem_id ? (await db.query('SELECT id, plaqueta, descricao, unidade_id FROM patrimonio_bens WHERE id = $1', [regras.inteiro(dados.bem_id)])).rows[0] : await acharBem(db, dados.plaqueta);
    exigir(bem, 'Bem não encontrado.');
    const doInventario = (await db.query('SELECT 1 FROM patrimonio_inventario_itens WHERE inventario_id = $1 AND bem_id = $2', [inv.id, bem.id])).rows[0];
    exigir(!doInventario, `${bem.plaqueta} faz parte deste inventário: confira-o normalmente.`);
    bemId = bem.id;
    descricao = descricao || bem.descricao;
    const ja = (await db.query('SELECT 1 FROM patrimonio_inventario_achados WHERE inventario_id = $1 AND bem_id = $2', [inv.id, bem.id])).rows[0];
    exigir(!ja, `${bem.plaqueta} já foi registrado como achado neste inventário.`);
  }
  exigir(descricao, 'Descreva o bem encontrado.');
  const setorId = regras.inteiro(dados.setor_id);
  if (setorId) exigir((await db.query('SELECT 1 FROM patrimonio_setores WHERE id = $1 AND unidade_id = $2', [setorId, inv.unidade_id])).rows[0], 'O setor informado não é desta unidade.');
  const r = await db.query(
    `INSERT INTO patrimonio_inventario_achados (inventario_id, tipo, bem_id, descricao, setor_id, foto_caminho, observacao, registrado_por)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
    [inv.id, tipo, bemId, descricao, setorId, dados.foto_caminho || null, regras.texto(dados.observacao, 1000), ator.usuarioId]
  );
  if (bemId) {
    await Bens.registrar(db, {
      bemId, evento: 'ocorrencia', usuarioId: ator.usuarioId, ip: ator.ip,
      descricao: `Encontrado em ${inv.unidade_nome} durante o inventário ${inv.numero} (fora da unidade cadastrada).`,
    });
  }
  return { inv, achado: r.rows[0] };
}

async function removerAchado(db, ator, invId, achadoId) {
  const inv = await exigirConferente(db, ator, invId);
  await db.query('DELETE FROM patrimonio_inventario_achados WHERE id = $1 AND inventario_id = $2 AND bem_cadastrado_id IS NULL', [regras.inteiro(achadoId), inv.id]);
  return inv;
}

// ── Encerramento ───────────────────────────────────────────────────────────
async function encerrar(db, ator, invId, opcoes = {}) {
  exigir(regras.podeGerenciarInventario(ator.ctx), 'Só o setor de Patrimônio encerra inventários.');
  const inv = await buscar(db, invId, { travar: true });
  exigir(inv, 'Inventário não encontrado.');
  exigir(inv.status === 'aberto', 'Este inventário não está aberto.');
  const lista = await itens(db, inv.id);
  const ach = await achados(db, inv.id);
  const evNaoLoc = [];
  const evLocalizado = [];
  const localDiferente = [];
  let foraJustificado = 0;

  for (const x of lista) {
    const atual = (await db.query('SELECT * FROM patrimonio_bens WHERE id = $1 FOR UPDATE', [x.bem_id])).rows[0];
    if (!x.conferido_em) {
      if (['manutencao', 'cedido'].includes(atual.situacao)) { foraJustificado++; continue; }
      if (atual.situacao === 'ativo') {
        await Bens.atualizarBem(db, atual, { situacao: 'nao_localizado' }, {
          usuarioId: ator.usuarioId, ip: ator.ip, evento: 'inventario_nao_localizado',
          descricao: `${inv.numero}: não localizado na contagem. Pendência de apuração.`,
        });
      }
      if (['ativo', 'nao_localizado'].includes(atual.situacao)) evNaoLoc.push(x.bem_id);
      continue;
    }
    const mud = {};
    if (atual.situacao === 'nao_localizado') mud.situacao = 'ativo';
    if (x.estado_encontrado && x.estado_encontrado !== atual.estado_conservacao) mud.estado_conservacao = x.estado_encontrado;
    if (Object.keys(mud).length) {
      await Bens.atualizarBem(db, atual, mud, {
        usuarioId: ator.usuarioId, ip: ator.ip, evento: mud.situacao ? 'inventario_localizado' : 'inventario_conferido',
        descricao: `${inv.numero}: ${mud.situacao ? 'localizado na contagem' : 'estado de conservação atualizado na contagem'}.`,
      });
      if (mud.situacao) evLocalizado.push(x.bem_id);
    }
    if (x.setor_encontrado_id && x.setor_encontrado_id !== atual.setor_id) localDiferente.push({ ...x, atual });
  }

  // Regularização de setor: vira mudança interna concluída (regra 10.3)
  let regularizados = 0;
  if (opcoes.regularizarSetores && localDiferente.length) {
    const porSetor = new Map();
    for (const x of localDiferente) {
      if (!porSetor.has(x.setor_encontrado_id)) porSetor.set(x.setor_encontrado_id, []);
      porSetor.get(x.setor_encontrado_id).push(x);
    }
    for (const [setorId, grupo] of porSetor) {
      const n = (await db.query("SELECT nextval('patrimonio_movimentacao_seq') AS n")).rows[0].n;
      const numero = `MOV-${String(n).padStart(6, '0')}`;
      const mov = (await db.query(
        `INSERT INTO patrimonio_movimentacoes (numero, tipo, status, motivo, unidade_origem_id, unidade_destino_id, setor_destino_id,
           solicitado_por, aprovado_por, aprovado_em, aprovacao_obs, concluido_em, inventario_id)
         VALUES ($1, 'mudanca_interna', 'concluida', $2, $3, $3, $4, $5, $5, NOW(), 'Regularização no encerramento do inventário', NOW(), $6) RETURNING id`,
        [numero, `Regularização de setor apurada no inventário ${inv.numero}`, inv.unidade_id, setorId, ator.usuarioId, inv.id]
      )).rows[0];
      for (const x of grupo) {
        await db.query(
          `INSERT INTO patrimonio_movimentacao_itens (movimentacao_id, bem_id, unidade_origem_id, setor_origem_id, responsavel_origem_id, centro_custo_origem_id, situacao_anterior)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [mov.id, x.bem_id, x.atual.unidade_id, x.atual.setor_id, x.atual.responsavel_id, x.atual.centro_custo_id, x.atual.situacao]
        );
        const atual = (await db.query('SELECT * FROM patrimonio_bens WHERE id = $1', [x.bem_id])).rows[0];
        await Bens.atualizarBem(db, atual, { setor_id: setorId }, {
          usuarioId: ator.usuarioId, ip: ator.ip, evento: 'mudanca_interna', descricao: `${numero}: setor regularizado no inventário ${inv.numero}.`,
        });
        regularizados++;
      }
    }
  }

  const resumo = {
    esperados: lista.length,
    conferidos: lista.filter(x => x.conferido_em).length,
    naoLocalizados: evNaoLoc.length,
    localizados: evLocalizado.length,
    localDiferente: localDiferente.length,
    regularizados,
    foraJustificado,
    achados: ach.length,
    semRegistro: ach.filter(a => a.tipo === 'sem_registro').length,
    outraUnidade: ach.filter(a => a.tipo === 'outra_unidade').length,
  };
  await db.query(
    "UPDATE patrimonio_inventarios SET status = 'encerrado', encerrado_por = $2, encerrado_em = NOW(), resumo = $3 WHERE id = $1",
    [inv.id, ator.usuarioId, JSON.stringify(resumo)]
  );
  await Bens.registrarLog(db, { acao: 'inventario_encerrado', descricao: `${inv.numero} encerrado`, dados: { inventario_id: inv.id, ...resumo }, usuarioId: ator.usuarioId, ip: ator.ip });

  // Relatório para assinatura da comissão e do gestor
  const membros = (await comissao(db, inv.id)).map(c => c.id);
  const listas = {
    naoLocalizados: await Bens.bensDetalhados(db, evNaoLoc),
    localDiferente: await Bens.bensDetalhados(db, localDiferente.map(x => x.bem_id)),
    achados: ach,
  };
  const termos = [await Termos.inventario(db, { inv, resumo, listas, comissao: membros, criadoPor: ator.usuarioId, ip: ator.ip })];

  // Novo termo de responsabilidade no fim do inventário (item 5.3)
  if (opcoes.termosResponsabilidade) {
    const r = await db.query(
      `SELECT responsavel_id, array_agg(id ORDER BY plaqueta) AS ids FROM patrimonio_bens
        WHERE unidade_id = $1 AND situacao NOT IN ('baixado', 'cancelado', 'nao_localizado') GROUP BY responsavel_id`,
      [inv.unidade_id]
    );
    for (const g of r.rows) {
      const t = await Termos.responsabilidade(db, {
        responsavelId: g.responsavel_id, unidadeId: inv.unidade_id, bemIds: g.ids, criadoPor: ator.usuarioId, ip: ator.ip,
        inventarioId: inv.id, motivo: `Termo renovado no encerramento do inventário ${inv.numero}.`,
      });
      if (t) termos.push(t);
    }
  }

  const Avisos = require('./avisos');
  const avisos = [{
    para: [inv.gestor_id, ...membros, ...await Avisos.gestoresDaUnidade(inv.unidade_id)],
    titulo: `Inventário encerrado: ${inv.numero}`,
    mensagem: `${resumo.conferidos} de ${resumo.esperados} bens conferidos; ${resumo.naoLocalizados} não localizados; ${resumo.achados} achados. Assine o relatório.`,
    link: `/patrimonio/inventarios/${inv.id}`,
  }];
  if (resumo.naoLocalizados) {
    avisos.push({ para: await Avisos.usuariosComPapel('patrimonio'), titulo: `${resumo.naoLocalizados} bens não localizados (${inv.numero})`, mensagem: 'Bens não localizados aguardam apuração.', link: `/patrimonio/bens?situacao=nao_localizado&unidade_id=${inv.unidade_id}` });
  }
  return { inv, resumo, termos, avisos };
}

async function cancelar(db, ator, invId, motivo) {
  exigir(regras.podeGerenciarInventario(ator.ctx), 'Só o setor de Patrimônio cancela inventários.');
  const inv = await buscar(db, invId, { travar: true });
  exigir(inv && inv.status === 'aberto', 'Este inventário não está aberto.');
  const m = regras.texto(motivo, 1000);
  exigir(m && m.length >= 10, 'Explique o motivo do cancelamento (pelo menos 10 caracteres).');
  await db.query(
    "UPDATE patrimonio_inventarios SET status = 'cancelado', cancelado_por = $2, cancelado_em = NOW(), cancelamento_motivo = $3 WHERE id = $1",
    [inv.id, ator.usuarioId, m]
  );
  await Bens.registrarLog(db, { acao: 'inventario_cancelado', descricao: `${inv.numero} cancelado: ${m}`, dados: { inventario_id: inv.id }, usuarioId: ator.usuarioId, ip: ator.ip });
  return inv;
}

module.exports = {
  buscar,
  comissao,
  ehComissao,
  podeVer,
  listar,
  abertosDaComissao,
  abertoParaConferir,
  itens,
  achados,
  abrir,
  acharBem,
  conferir,
  desfazerConferencia,
  registrarAchado,
  removerAchado,
  encerrar,
  cancelar,
};
