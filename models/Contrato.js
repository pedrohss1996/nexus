const { query, transaction } = require('../config/database');

// Chave do advisory lock que serializa a geração de código por unidade
// (pg_advisory_xact_lock(chave, unidade)). Valor arbitrário, só precisa ser
// único entre os locks do sistema.
const LOCK_CODIGO_CONTRATO = 27027;
const PADRAO_CODIGO = /^CTR-\d+$/i;

// Escopo das listagens e do painel: um conjunto de unidades e, opcional, o
// filtro de emenda (sub-unidade): null = todas, 'nenhuma' = só contratos sem
// emenda, ou o id da emenda. Sempre dois parâmetros: $a = int[], $b = text.
function normalizarEscopo(e) {
  if (e && typeof e === 'object' && Array.isArray(e.unidades)) return { unidades: e.unidades, emenda: e.emenda || null };
  return { unidades: e ? [parseInt(e, 10)] : [], emenda: null };
}
function sqlEscopo(alias, a, b) {
  const col = alias ? alias + '.' : '';
  return `${col}unidade_id = ANY($${a}::int[]) AND ($${b}::text IS NULL OR ($${b}::text = 'nenhuma' AND ${col}emenda_id IS NULL) OR ${col}emenda_id::text = $${b}::text)`;
}
function valoresEscopo(e) {
  return [e.unidades, e.emenda == null ? null : String(e.emenda)];
}

class Contrato {
  // ─── CRUD principal ───────────────────────────────────────────────
  // Cria o contrato numa transação com advisory lock por unidade: o código
  // automático (CTR-0001...) é calculado e gravado sem corrida. Se o código
  // veio vazio, ou no formato automático mas já foi usado (outra pessoa salvou
  // antes com a mesma sugestão), gera o próximo livre. Código personalizado
  // repetido continua dando erro de unicidade (23505).
  static async criar(dados) {
    return transaction(async (cliente) => {
      const unidadeId = dados.unidade_id || null;
      await cliente.query('SELECT pg_advisory_xact_lock($1, $2)', [LOCK_CODIGO_CONTRATO, unidadeId || 0]);

      let codigo = String(dados.codigo || '').trim();
      if (!codigo || PADRAO_CODIGO.test(codigo)) {
        const usado = codigo && (await cliente.query(
          'SELECT 1 FROM contratos WHERE COALESCE(unidade_id, 0) = $1 AND codigo = $2 LIMIT 1',
          [unidadeId || 0, codigo]
        )).rows.length > 0;
        if (!codigo || usado) codigo = await Contrato.proximoCodigo(unidadeId, cliente);
      }
      return Contrato._inserir({ ...dados, codigo }, cliente);
    });
  }

  static async _inserir(dados, cliente) {
    const sql = `
      INSERT INTO contratos (
        codigo, nome, tipo, descricao, fornecedor_id, empresa_contratada,
        responsavel_interno_id, departamento_responsavel,
        valor_total, valor_mensal, moeda, forma_pagamento,
        indice_reajuste, indice_reajuste_outro,
        data_inicio, data_termino, prazo_meses, data_proximo_reajuste,
        status, unidade_id, emenda_id
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21
      ) RETURNING *`;
    const v = [
      dados.codigo, dados.nome, dados.tipo, dados.descricao || null,
      dados.fornecedor_id || null, dados.empresa_contratada || null,
      dados.responsavel_interno_id || null, dados.departamento_responsavel || null,
      dados.valor_total || null, dados.valor_mensal || null,
      dados.moeda || 'BRL', dados.forma_pagamento || null,
      dados.indice_reajuste || null, dados.indice_reajuste_outro || null,
      dados.data_inicio || null, dados.data_termino || null,
      dados.prazo_meses || null, dados.data_proximo_reajuste || null,
      dados.status || 'ativo', dados.unidade_id || null,
      dados.emenda_id || null
    ];
    const r = await cliente.query(sql, v);
    return r.rows[0];
  }

  static async atualizar(id, dados, unidadeId) {
    const sql = `
      UPDATE contratos SET
        nome=$1, tipo=$2, descricao=$3, fornecedor_id=$4, empresa_contratada=$5,
        responsavel_interno_id=$6, departamento_responsavel=$7,
        valor_total=$8, valor_mensal=$9, moeda=$10, forma_pagamento=$11,
        indice_reajuste=$12, indice_reajuste_outro=$13,
        data_inicio=$14, data_termino=$15, prazo_meses=$16, data_proximo_reajuste=$17,
        status=$18, unidade_id=$19, emenda_id=$22, atualizado_em=NOW()
      WHERE id=$20 AND unidade_id=$21
      RETURNING *`;
    const v = [
      dados.nome, dados.tipo, dados.descricao || null,
      dados.fornecedor_id || null, dados.empresa_contratada || null,
      dados.responsavel_interno_id || null, dados.departamento_responsavel || null,
      dados.valor_total || null, dados.valor_mensal || null,
      dados.moeda || 'BRL', dados.forma_pagamento || null,
      dados.indice_reajuste || null, dados.indice_reajuste_outro || null,
      dados.data_inicio || null, dados.data_termino || null,
      dados.prazo_meses || null, dados.data_proximo_reajuste || null,
      // A unidade não pode ser trocada por um payload do cliente: mantém-se a
      // unidade ativa, que é a mesma exigida no WHERE.
      dados.status || 'ativo', unidadeId, id, unidadeId,
      dados.emenda_id || null
    ];
    const r = await query(sql, v);
    return r.rows[0];
  }

  // unidadeId é obrigatório em todas as leituras: um contrato de outra unidade
  // deve se comportar como inexistente, não como "acesso negado".
  static async buscarPorId(id, unidadeId) {
    const sql = `
      SELECT c.*,
        f.razao_social AS fornecedor_nome, f.nome_fantasia AS fornecedor_fantasia, f.cnpj AS fornecedor_cnpj,
        u.nome AS responsavel_nome,
        e.sequencial AS emenda_sequencial, e.numero_emenda AS emenda_numero,
        e.parlamentar AS emenda_parlamentar, e.tipo AS emenda_tipo, e.ativo AS emenda_ativa
      FROM contratos c
      LEFT JOIN fornecedores f ON f.id = c.fornecedor_id
      LEFT JOIN usuarios u ON u.id = c.responsavel_interno_id
      LEFT JOIN emendas_parlamentares e ON e.id = c.emenda_id
      WHERE c.id = $1 AND c.unidade_id = $2`;
    const r = await query(sql, [id, unidadeId]);
    return r.rows[0];
  }

  // filtros.escopo: { unidades: int[], emenda } (ou filtros.unidade_id, legado)
  static async listar(filtros = {}) {
    const esc = normalizarEscopo(filtros.escopo || filtros.unidade_id);
    let sql = `
      SELECT c.*,
        f.nome_fantasia AS fornecedor_fantasia, f.razao_social AS fornecedor_razao,
        u.nome AS responsavel_nome,
        un.nome AS unidade_nome,
        e.sequencial AS emenda_sequencial, e.parlamentar AS emenda_parlamentar
      FROM contratos c
      LEFT JOIN fornecedores f ON f.id = c.fornecedor_id
      LEFT JOIN usuarios u ON u.id = c.responsavel_interno_id
      LEFT JOIN unidades un ON un.id = c.unidade_id
      LEFT JOIN emendas_parlamentares e ON e.id = c.emenda_id
      WHERE ${sqlEscopo('c', 1, 2)}`;
    const v = valoresEscopo(esc);
    let n = 3;

    if (filtros.status) { sql += ` AND c.status = $${n}`; v.push(filtros.status); n++; }
    if (filtros.tipo) { sql += ` AND c.tipo = $${n}`; v.push(filtros.tipo); n++; }
    if (filtros.busca) {
      sql += ` AND (c.nome ILIKE $${n} OR c.codigo ILIKE $${n} OR c.empresa_contratada ILIKE $${n} OR f.nome_fantasia ILIKE $${n} OR f.razao_social ILIKE $${n})`;
      v.push(`%${filtros.busca}%`); n++;
    }
    if (filtros.departamento) { sql += ` AND c.departamento_responsavel = $${n}`; v.push(filtros.departamento); n++; }
    if (filtros.mes) {
      sql += ` AND c.data_inicio IS NOT NULL AND c.data_termino IS NOT NULL
        AND c.data_inicio <= (DATE_TRUNC('month', $${n}::date) + INTERVAL '1 month' - INTERVAL '1 day')::date
        AND c.data_termino >= DATE_TRUNC('month', $${n}::date)::date`;
      v.push(filtros.mes + '-01'); n++;
    }
    sql += ' ORDER BY c.criado_em DESC';

    // Paginação opcional: quando `pag` vem preenchido a query devolve também a
    // coluna _total (COUNT(*) OVER()), evitando uma segunda ida ao banco.
    if (filtros.pag) {
      sql = sql.replace('SELECT c.*,', 'SELECT c.*, COUNT(*) OVER() AS _total,');
      sql += ` LIMIT $${n} OFFSET $${n + 1}`;
      v.push(filtros.pag.porPagina, filtros.pag.offset);
    }

    const r = await query(sql, v);
    return r.rows;
  }

  static async excluir(id, unidadeId) {
    const r = await query(
      'DELETE FROM contratos WHERE id = $1 AND unidade_id = $2 RETURNING id',
      [id, unidadeId]
    );
    return r.rows[0];
  }

  static async cancelar(id, motivo, unidadeId) {
    const r = await query(
      `UPDATE contratos SET status='cancelado', motivo_cancelamento=$2, data_cancelamento=NOW(), atualizado_em=NOW()
       WHERE id=$1 AND unidade_id=$3 RETURNING *`,
      [id, motivo, unidadeId]
    );
    return r.rows[0];
  }

  // ─── Dashboard / Estatísticas ─────────────────────────────────────
  static async dashboard(escopo) {
    const ev = valoresEscopo(normalizarEscopo(escopo));
    const [stats, porTipo, porStatus, porDepto] = await Promise.all([
      query(`
        SELECT
          COUNT(*) FILTER (WHERE status='ativo') AS ativos,
          COUNT(*) FILTER (WHERE status='suspenso') AS suspensos,
          COUNT(*) FILTER (WHERE status='encerrado') AS encerrados,
          COUNT(*) FILTER (WHERE status='em_renovacao') AS em_renovacao,
          COALESCE(SUM(valor_total) FILTER (WHERE status IN ('ativo','em_renovacao')), 0) AS valor_total_ativo,
          COALESCE(SUM(valor_mensal) FILTER (WHERE status IN ('ativo','em_renovacao')), 0) AS valor_mensal_ativo,
          COUNT(*) FILTER (WHERE data_termino BETWEEN NOW() AND NOW() + INTERVAL '30 days' AND status='ativo') AS vencendo_30,
          COUNT(*) FILTER (WHERE data_termino BETWEEN NOW() AND NOW() + INTERVAL '60 days' AND status='ativo') AS vencendo_60,
          COUNT(*) FILTER (WHERE data_termino BETWEEN NOW() AND NOW() + INTERVAL '90 days' AND status='ativo') AS vencendo_90,
          COUNT(*) AS total
        FROM contratos
        WHERE ${sqlEscopo(null, 1, 2)}
      `, ev),
      query(`SELECT tipo, COUNT(*) AS qtd FROM contratos WHERE status IN ('ativo','em_renovacao') AND ${sqlEscopo(null, 1, 2)} GROUP BY tipo ORDER BY qtd DESC`, ev),
      query(`SELECT status, COUNT(*) AS qtd FROM contratos WHERE ${sqlEscopo(null, 1, 2)} GROUP BY status`, ev),
      query(`SELECT departamento_responsavel AS depto, COUNT(*) AS qtd FROM contratos WHERE departamento_responsavel IS NOT NULL AND ${sqlEscopo(null, 1, 2)} GROUP BY departamento_responsavel ORDER BY qtd DESC LIMIT 10`, ev)
    ]);
    return { stats: stats.rows[0], porTipo: porTipo.rows, porStatus: porStatus.rows, porDepto: porDepto.rows };
  }

  // ─── Alertas ──────────────────────────────────────────────────────
  static async alertas(escopo) {
    const ev = valoresEscopo(normalizarEscopo(escopo));
    const [vencendo, reajustes, obrigacoesAtrasadas, slaFora] = await Promise.all([
      query(`
        SELECT id, codigo, nome, data_termino, status,
          EXTRACT(DAY FROM data_termino - NOW())::int AS dias_restantes
        FROM contratos
        WHERE status = 'ativo' AND data_termino BETWEEN NOW() AND NOW() + INTERVAL '90 days'
          AND ${sqlEscopo(null, 1, 2)}
        ORDER BY data_termino ASC`, ev),
      query(`
        SELECT id, codigo, nome, data_proximo_reajuste, indice_reajuste
        FROM contratos
        WHERE status = 'ativo' AND data_proximo_reajuste BETWEEN NOW() AND NOW() + INTERVAL '60 days'
          AND ${sqlEscopo(null, 1, 2)}
        ORDER BY data_proximo_reajuste ASC`, ev),
      query(`
        SELECT o.*, c.codigo AS contrato_codigo, c.nome AS contrato_nome
        FROM contrato_obrigacoes o
        JOIN contratos c ON c.id = o.contrato_id
        WHERE (o.status = 'atrasado' OR (o.status = 'pendente' AND o.prazo < NOW()))
          AND ${sqlEscopo('c', 1, 2)}
        ORDER BY o.prazo ASC`, ev),
      query(`
        SELECT s.*, c.codigo AS contrato_codigo, c.nome AS contrato_nome
        FROM contrato_slas s
        JOIN contratos c ON c.id = s.contrato_id
        WHERE s.status = 'fora' AND ${sqlEscopo('c', 1, 2)}
        ORDER BY s.data_medicao DESC LIMIT 20`, ev)
    ]);
    return { vencendo: vencendo.rows, reajustes: reajustes.rows, obrigacoesAtrasadas: obrigacoesAtrasadas.rows, slaFora: slaFora.rows };
  }

  // ─── Obrigações ───────────────────────────────────────────────────
  static async listarObrigacoes(contratoId) {
    const r = await query(`
      SELECT o.*, u.nome AS responsavel_nome
      FROM contrato_obrigacoes o LEFT JOIN usuarios u ON u.id = o.responsavel_id
      WHERE o.contrato_id = $1 ORDER BY o.prazo ASC`, [contratoId]);
    return r.rows;
  }

  static async criarObrigacao(dados) {
    const r = await query(`
      INSERT INTO contrato_obrigacoes (contrato_id, descricao, responsavel_id, prazo, frequencia, status)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [dados.contrato_id, dados.descricao, dados.responsavel_id || null, dados.prazo || null, dados.frequencia || null, dados.status || 'pendente']);
    return r.rows[0];
  }

  // Sub-recursos: toda operação por id também exige o contrato_id da rota
  // (já validado contra a unidade por middlewares/contratoScope.js). Sem isso,
  // bastava trocar o id na URL para alterar item de contrato de outra unidade.
  static async atualizarObrigacao(id, contratoId, dados) {
    const r = await query(`
      UPDATE contrato_obrigacoes SET descricao=$1, responsavel_id=$2, prazo=$3, frequencia=$4, status=$5, atualizado_em=NOW()
      WHERE id=$6 AND contrato_id=$7 RETURNING *`,
      [dados.descricao, dados.responsavel_id || null, dados.prazo || null, dados.frequencia || null, dados.status || 'pendente', id, contratoId]);
    return r.rows[0];
  }

  static async excluirObrigacao(id, contratoId) {
    const r = await query('DELETE FROM contrato_obrigacoes WHERE id=$1 AND contrato_id=$2', [id, contratoId]);
    return r.rowCount > 0;
  }

  // ─── Pagamentos ───────────────────────────────────────────────────
  static async listarPagamentos(contratoId) {
    const r = await query(`
      SELECT p.*, u.nome AS aprovador_nome
      FROM contrato_pagamentos p LEFT JOIN usuarios u ON u.id = p.responsavel_aprovacao_id
      WHERE p.contrato_id = $1 ORDER BY p.data_pagamento DESC`, [contratoId]);
    return r.rows;
  }

  static async criarPagamento(dados) {
    const r = await query(`
      INSERT INTO contrato_pagamentos (contrato_id, data_pagamento, valor_pago, numero_nota, responsavel_aprovacao_id, status)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [dados.contrato_id, dados.data_pagamento, dados.valor_pago, dados.numero_nota || null, dados.responsavel_aprovacao_id || null, dados.status || 'pago']);
    return r.rows[0];
  }

  static async excluirPagamento(id, contratoId) {
    const r = await query('DELETE FROM contrato_pagamentos WHERE id=$1 AND contrato_id=$2', [id, contratoId]);
    return r.rowCount > 0;
  }

  static async resumoFinanceiro(contratoId) {
    const r = await query(`
      SELECT
        c.valor_total AS valor_contratado,
        COALESCE(SUM(p.valor_pago), 0) AS valor_executado,
        c.valor_total - COALESCE(SUM(p.valor_pago), 0) AS valor_restante
      FROM contratos c
      LEFT JOIN contrato_pagamentos p ON p.contrato_id = c.id AND p.status = 'pago'
      WHERE c.id = $1
      GROUP BY c.id`, [contratoId]);
    return r.rows[0] || { valor_contratado: 0, valor_executado: 0, valor_restante: 0 };
  }

  // ─── SLAs ─────────────────────────────────────────────────────────
  static async listarSLAs(contratoId) {
    const r = await query('SELECT * FROM contrato_slas WHERE contrato_id=$1 ORDER BY data_medicao DESC', [contratoId]);
    return r.rows;
  }

  static async criarSLA(dados) {
    const r = await query(`
      INSERT INTO contrato_slas (contrato_id, nome_indicador, meta, valor_medido, data_medicao, status)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [dados.contrato_id, dados.nome_indicador, dados.meta || null, dados.valor_medido || null, dados.data_medicao, dados.status || 'dentro']);
    return r.rows[0];
  }

  static async excluirSLA(id, contratoId) {
    const r = await query('DELETE FROM contrato_slas WHERE id=$1 AND contrato_id=$2', [id, contratoId]);
    return r.rowCount > 0;
  }

  static async taxaCumprimentoSLA(contratoId) {
    const r = await query(`
      SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE status='dentro') AS cumpridos
      FROM contrato_slas WHERE contrato_id=$1`, [contratoId]);
    const row = r.rows[0];
    const total = parseInt(row.total) || 0;
    const cumpridos = parseInt(row.cumpridos) || 0;
    return { total, cumpridos, taxa: total > 0 ? Math.round((cumpridos / total) * 100) : 100 };
  }

  // ─── Aditivos ─────────────────────────────────────────────────────
  static async listarAditivos(contratoId) {
    const r = await query('SELECT * FROM contrato_aditivos WHERE contrato_id=$1 ORDER BY data_aditivo DESC', [contratoId]);
    return r.rows;
  }

  // Registra o aditivo e aplica ao contrato (novo valor / nova data de
  // término) numa única transação: antes eram 3 escritas soltas, e uma falha no
  // meio deixava aditivo gravado sem efeito (ou o contrário). Os valores
  // anteriores ficam no próprio aditivo para permitir desfazê-lo.
  static async criarAditivo(dados, unidadeId, usuarioId) {
    return transaction(async (cliente) => {
      const c = await cliente.query(
        'SELECT id, valor_total, data_termino FROM contratos WHERE id = $1 AND unidade_id = $2 FOR UPDATE',
        [dados.contrato_id, unidadeId]
      );
      const contrato = c.rows[0];
      if (!contrato) return null;

      const novoValor = dados.novo_valor || null;
      const novaData = dados.nova_data_termino || null;
      const r = await cliente.query(`
        INSERT INTO contrato_aditivos
          (contrato_id, tipo, data_aditivo, novo_valor, nova_data_termino, descricao,
           valor_total_anterior, data_termino_anterior, reversivel)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true) RETURNING *`,
        [dados.contrato_id, dados.tipo, dados.data_aditivo, novoValor, novaData, dados.descricao || null,
         contrato.valor_total, contrato.data_termino]);

      if (novoValor || novaData) {
        await cliente.query(
          `UPDATE contratos SET valor_total = COALESCE($1, valor_total),
                                data_termino = COALESCE($2, data_termino),
                                atualizado_em = NOW()
            WHERE id = $3 AND unidade_id = $4`,
          [novoValor, novaData, dados.contrato_id, unidadeId]
        );
      }

      const audit = (campo, antes, depois) => cliente.query(
        `INSERT INTO contratos_auditoria (contrato_id, usuario_id, campo, valor_anterior, valor_novo)
         VALUES ($1,$2,$3,$4,$5)`, [dados.contrato_id, usuarioId, campo, antes, depois]);
      await audit('aditivo_criado', null, dados.tipo);
      if (novoValor) await audit('valor_total', contrato.valor_total != null ? String(contrato.valor_total) : '', String(novoValor));
      if (novaData) await audit('data_termino', contrato.data_termino != null ? String(contrato.data_termino) : '', String(novaData));

      return r.rows[0];
    });
  }

  // Exclui um aditivo do contrato. Comportamento:
  //  - aditivo registrado com valores anteriores (reversivel): só o mais
  //    recente do contrato pode ser excluído, e o valor/data que ele aplicou é
  //    devolvido ao anterior — desde que o contrato ainda esteja com o valor do
  //    aditivo (se alguém editou o contrato depois, a edição manual prevalece);
  //  - aditivo antigo (sem valores anteriores): remove só o registro; os
  //    valores atuais do contrato não mudam.
  // Devolve { ok, revertidos[], aviso } ou { ok:false, motivo }.
  static async excluirAditivo(id, contratoId, unidadeId, usuarioId) {
    return transaction(async (cliente) => {
      const c = await cliente.query(
        'SELECT id, valor_total, data_termino FROM contratos WHERE id = $1 AND unidade_id = $2 FOR UPDATE',
        [contratoId, unidadeId]
      );
      const contrato = c.rows[0];
      if (!contrato) return { ok: false, motivo: 'Contrato não encontrado.' };

      const a = await cliente.query('SELECT * FROM contrato_aditivos WHERE id = $1 AND contrato_id = $2', [id, contratoId]);
      const aditivo = a.rows[0];
      if (!aditivo) return { ok: false, motivo: 'Aditivo não encontrado.' };

      const revertidos = [];
      let aviso = null;
      if (aditivo.reversivel) {
        const ultimo = await cliente.query(
          'SELECT MAX(id) AS id FROM contrato_aditivos WHERE contrato_id = $1 AND reversivel = true', [contratoId]);
        if (String(ultimo.rows[0].id) !== String(aditivo.id)) {
          return { ok: false, motivo: 'Exclua antes os aditivos mais recentes deste contrato (a exclusão desfaz os valores na ordem inversa).' };
        }
        const mesmoValor = aditivo.novo_valor != null && contrato.valor_total != null
          && Number(aditivo.novo_valor) === Number(contrato.valor_total);
        const mesmaData = aditivo.nova_data_termino != null && contrato.data_termino != null
          && new Date(aditivo.nova_data_termino).getTime() === new Date(contrato.data_termino).getTime();
        if (mesmoValor) revertidos.push(['valor_total', contrato.valor_total, aditivo.valor_total_anterior]);
        if (mesmaData) revertidos.push(['data_termino', contrato.data_termino, aditivo.data_termino_anterior]);
        if ((aditivo.novo_valor != null && !mesmoValor) || (aditivo.nova_data_termino != null && !mesmaData)) {
          aviso = 'O contrato foi alterado depois do aditivo; os valores editados manualmente foram mantidos.';
        }
        for (const [campo, , anterior] of revertidos) {
          await cliente.query(`UPDATE contratos SET ${campo} = $1, atualizado_em = NOW() WHERE id = $2`, [anterior, contratoId]);
        }
      } else if (aditivo.novo_valor != null || aditivo.nova_data_termino != null) {
        aviso = 'Aditivo antigo, sem registro dos valores anteriores: o valor e a data atuais do contrato foram mantidos.';
      }

      await cliente.query('DELETE FROM contrato_aditivos WHERE id = $1 AND contrato_id = $2', [id, contratoId]);

      const audit = (campo, antes, depois) => cliente.query(
        `INSERT INTO contratos_auditoria (contrato_id, usuario_id, campo, valor_anterior, valor_novo)
         VALUES ($1,$2,$3,$4,$5)`, [contratoId, usuarioId, campo, antes, depois]);
      await audit('aditivo_excluido', aditivo.tipo, null);
      for (const [campo, atual, anterior] of revertidos) {
        await audit(campo, atual != null ? String(atual) : '', anterior != null ? String(anterior) : '');
      }
      return { ok: true, revertidos: revertidos.map(r => r[0]), aviso };
    });
  }

  // ─── Anexos ───────────────────────────────────────────────────────
  static async listarAnexos(contratoId) {
    const r = await query(`
      SELECT a.*, u.nome AS criador_nome
      FROM contrato_anexos a LEFT JOIN usuarios u ON u.id = a.criado_por
      WHERE a.contrato_id=$1 ORDER BY a.criado_em DESC`, [contratoId]);
    return r.rows;
  }

  static async criarAnexo(dados) {
    const r = await query(`
      INSERT INTO contrato_anexos (contrato_id, nome_original, nome_arquivo, caminho, tipo, tamanho, criado_por)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [dados.contrato_id, dados.nome_original, dados.nome_arquivo, dados.caminho, dados.tipo || null, dados.tamanho || null, dados.criado_por || null]);
    return r.rows[0];
  }

  static async buscarAnexo(id, contratoId) {
    const r = await query('SELECT * FROM contrato_anexos WHERE id=$1 AND contrato_id=$2', [id, contratoId]);
    return r.rows[0];
  }

  static async excluirAnexo(id, contratoId) {
    const r = await query('DELETE FROM contrato_anexos WHERE id=$1 AND contrato_id=$2', [id, contratoId]);
    return r.rowCount > 0;
  }

  // ─── Auditoria ────────────────────────────────────────────────────
  static async listarAuditoria(contratoId) {
    const r = await query(`
      SELECT a.*, u.nome AS usuario_nome
      FROM contratos_auditoria a LEFT JOIN usuarios u ON u.id = a.usuario_id
      WHERE a.contrato_id=$1 ORDER BY a.criado_em DESC`, [contratoId]);
    return r.rows;
  }

  static async registrarAuditoria(contratoId, usuarioId, campo, valorAnterior, valorNovo) {
    await query(`
      INSERT INTO contratos_auditoria (contrato_id, usuario_id, campo, valor_anterior, valor_novo)
      VALUES ($1,$2,$3,$4,$5)`, [contratoId, usuarioId, campo, valorAnterior, valorNovo]);
  }

  // ─── Gráfico: custo mensal por período ─────────────────────────────
  static async custoMensalPorPeriodo(dataInicio, dataFim, escopo) {
    const ev = valoresEscopo(normalizarEscopo(escopo));
    const sql = `
      SELECT
        TO_CHAR(mes, 'YYYY-MM') AS ano_mes,
        TO_CHAR(mes, 'Mon/YY') AS label,
        COALESCE(SUM(c.valor_mensal), 0) AS valor,
        COUNT(c.id) AS qtd_contratos
      FROM generate_series($1::date, $2::date, '1 month'::interval) AS mes
      LEFT JOIN contratos c ON
        c.status IN ('ativo', 'em_renovacao')
        AND ${sqlEscopo('c', 3, 4)}
        AND c.data_inicio IS NOT NULL
        AND c.data_termino IS NOT NULL
        AND c.valor_mensal IS NOT NULL
        AND c.valor_mensal > 0
        AND c.data_inicio <= (mes + INTERVAL '1 month' - INTERVAL '1 day')::date
        AND c.data_termino >= mes::date
      GROUP BY mes
      ORDER BY mes`;
    const r = await query(sql, [dataInicio, dataFim, ...ev]);
    return r.rows;
  }

  // ─── Helpers ──────────────────────────────────────────────────────
  // Próximo código automático da unidade: maior número CTR-NNNN + 1. É só
  // sugestão quando chamado fora de Contrato.criar; o valor definitivo é
  // calculado de novo dentro da transação com lock.
  static async proximoCodigo(unidadeId, cliente = null) {
    const r = await (cliente || { query }).query(
      `SELECT COALESCE(MAX(substring(codigo from '^[Cc][Tt][Rr]-(\\d+)$')::bigint), 0) + 1 AS n
         FROM contratos
        WHERE COALESCE(unidade_id, 0) = $1 AND codigo ~* '^CTR-\\d+$'`,
      [unidadeId || 0]
    );
    return 'CTR-' + String(r.rows[0].n).padStart(4, '0');
  }

  static async listarDepartamentos(escopo) {
    const r = await query(
      `SELECT DISTINCT departamento_responsavel AS d FROM contratos
       WHERE departamento_responsavel IS NOT NULL AND ${sqlEscopo(null, 1, 2)} ORDER BY 1`,
      valoresEscopo(normalizarEscopo(escopo))
    );
    return r.rows.map(row => row.d);
  }

  // Confirma que um contrato pertence à unidade ativa — usado antes de operar
  // sobre sub-recursos (obrigações, pagamentos, SLAs, aditivos, anexos), cujo
  // contrato_id chega pelo corpo da requisição.
  // Unidade dona do contrato (ou null se não existir)
  static async unidadeDe(contratoId) {
    const id = parseInt(contratoId, 10);
    if (!id || Number.isNaN(id)) return null;
    const r = await query('SELECT unidade_id FROM contratos WHERE id = $1', [id]);
    return r.rows[0] ? r.rows[0].unidade_id : null;
  }

  static async pertenceAUnidade(contratoId, unidadeId) {
    const id = parseInt(contratoId, 10);
    if (!id || Number.isNaN(id) || !unidadeId) return false;
    const r = await query(
      'SELECT 1 FROM contratos WHERE id = $1 AND unidade_id = $2 LIMIT 1',
      [id, unidadeId]
    );
    return r.rows.length > 0;
  }
}

module.exports = Contrato;
