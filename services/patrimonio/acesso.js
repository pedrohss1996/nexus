// Patrimônio: contexto de acesso do usuário logado
//
// Monta o ctx usado pelas regras de permissão (services/patrimonio/regras.js):
//   - admin do sistema: tudo;
//   - papéis do módulo: grupos marcados em Patrimônio › Configurações como
//     Setor de Patrimônio, Financeiro/Contabilidade ou Diretoria;
//   - gestor de unidade: perfil "gestor" (nas unidades a que tem acesso) ou
//     líder de um grupo da unidade;
//   - responsável: vê os bens sob sua guarda (checado bem a bem).

const { query } = require('../../config/database');
const regras = require('./regras');

async function papeisDoUsuario(usuarioId) {
  const r = await query(
    `SELECT DISTINCT pp.papel
       FROM patrimonio_papeis pp
       JOIN grupos g ON g.id = pp.grupo_id AND g.ativo = true
       JOIN unidades u ON u.id = g.unidade_id AND u.ativo = true
       JOIN usuarios_grupos ug ON ug.grupo_id = g.id
      WHERE ug.usuario_id = $1`,
    [usuarioId]
  );
  return new Set(r.rows.map(x => x.papel));
}

async function unidadesComoLider(usuarioId) {
  const r = await query(
    `SELECT DISTINCT ug.unidade_id
       FROM usuarios_grupos ug
       JOIN grupos g ON g.id = ug.grupo_id AND g.ativo = true
       JOIN unidades u ON u.id = ug.unidade_id AND u.ativo = true
      WHERE ug.usuario_id = $1 AND ug.is_lider = true`,
    [usuarioId]
  );
  return r.rows.map(x => x.unidade_id);
}

// Contexto do usuário da requisição (calculado uma vez por requisição)
async function contexto(req) {
  if (req._ctxPatrimonio) return req._ctxPatrimonio;
  const user = req.user;
  if (!user) return null;
  const admin = user.perfil === 'admin';
  const papeis = admin ? new Set() : await papeisDoUsuario(user.id);
  const gestor = new Set();
  if (user.perfil === 'gestor' && Array.isArray(req.unidadesPermitidas)) {
    req.unidadesPermitidas.forEach(id => gestor.add(parseInt(id, 10)));
  }
  if (!admin) (await unidadesComoLider(user.id)).forEach(id => gestor.add(id));

  const ctx = { userId: user.id, admin, papeis, unidadesGestor: gestor };
  ctx.verTudo = regras.verTudo(ctx);
  ctx.podeCadastrar = regras.podeCadastrar(ctx);
  ctx.podeEditarContabil = regras.podeEditarContabil(ctx);
  ctx.podeConfigurar = regras.podeConfigurar(ctx);
  ctx.podeGerenciarPapeis = regras.podeGerenciarPapeis(ctx);
  req._ctxPatrimonio = ctx;
  return ctx;
}

// Filtro SQL de visibilidade sobre o alias `b` (patrimonio_bens).
// Quem vê tudo: sem filtro. Demais: bens das unidades onde é gestor ou sob
// sua responsabilidade. `n` é o próximo índice de parâmetro livre.
function filtroVisibilidade(ctx, n) {
  if (ctx.verTudo) return { sql: '', valores: [] };
  return {
    sql: ` AND (b.unidade_id = ANY($${n}::int[]) OR b.responsavel_id = $${n + 1})`,
    valores: [[...ctx.unidadesGestor], ctx.userId],
  };
}

// Unidades que o usuário pode usar nos filtros e no cadastro
async function unidadesVisiveis(ctx) {
  if (ctx.verTudo) {
    const r = await query('SELECT id, nome FROM unidades WHERE ativo = true ORDER BY nome');
    return r.rows;
  }
  const ids = [...ctx.unidadesGestor];
  const r = await query(
    `SELECT DISTINCT u.id, u.nome FROM unidades u
      WHERE u.ativo = true
        AND (u.id = ANY($1::int[])
             OR u.id IN (SELECT unidade_id FROM patrimonio_bens WHERE responsavel_id = $2))
      ORDER BY u.nome`,
    [ids, ctx.userId]
  );
  return r.rows;
}

// Responsável por algum bem? (dá acesso ao módulo a quem não é gestor)
// Quem não tem papel nem gestão ainda entra no módulo se: é responsável por
// algum bem, está na comissão de um inventário aberto ou é o novo
// responsável de uma transferência em andamento (precisa ver o pedido).
async function ehResponsavelDeAlgum(ctx) {
  const r = await query(
    `SELECT 1 FROM patrimonio_bens WHERE responsavel_id = $1 AND situacao <> 'cancelado'
     UNION ALL
     SELECT 1 FROM patrimonio_inventario_comissao c JOIN patrimonio_inventarios i ON i.id = c.inventario_id
      WHERE c.usuario_id = $1 AND i.status = 'aberto'
     UNION ALL
     SELECT 1 FROM patrimonio_movimentacoes m
      WHERE m.responsavel_destino_id = $1 AND m.status IN ('solicitada', 'aguardando_patrimonio', 'em_transito')
     LIMIT 1`,
    [ctx.userId]
  );
  return r.rows.length > 0;
}

module.exports = {
  contexto,
  filtroVisibilidade,
  unidadesVisiveis,
  ehResponsavelDeAlgum,
  papeisDoUsuario,
};
