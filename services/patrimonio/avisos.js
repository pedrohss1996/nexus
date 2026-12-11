// Patrimônio: quem recebe cada aviso e envio das notificações
//
// Os avisos usam o módulo Notificações (sino do topo). O link vai no texto da
// mensagem ("Acesse: /patrimonio/..."), como nos outros módulos. Um aviso que
// falha não desfaz a operação: é registrado no console e segue.

const { query } = require('../../config/database');

// Gestores da unidade: líderes de grupo da unidade e usuários de perfil
// gestor com acesso a ela (grupo da unidade ou de unidade de acesso total)
async function gestoresDaUnidade(unidadeId) {
  const r = await query(
    `SELECT DISTINCT u.id
       FROM usuarios u
       JOIN usuarios_grupos ug ON ug.usuario_id = u.id
       JOIN grupos g ON g.id = ug.grupo_id AND g.ativo = true
       JOIN unidades un ON un.id = ug.unidade_id AND un.ativo = true
      WHERE u.ativo = true
        AND ((ug.unidade_id = $1 AND ug.is_lider = true)
             OR (u.perfil = 'gestor' AND (ug.unidade_id = $1 OR un.acesso_total)))`,
    [unidadeId]
  );
  return r.rows.map(x => x.id);
}

// Integrantes dos grupos com o papel (patrimonio, contabilidade, diretoria)
async function usuariosComPapel(papel) {
  const r = await query(
    `SELECT DISTINCT u.id
       FROM patrimonio_papeis pp
       JOIN grupos g ON g.id = pp.grupo_id AND g.ativo = true
       JOIN usuarios_grupos ug ON ug.grupo_id = g.id
       JOIN usuarios u ON u.id = ug.usuario_id AND u.ativo = true
      WHERE pp.papel = $1`,
    [papel]
  );
  return r.rows.map(x => x.id);
}

// Quem aprova baixa: a Diretoria; enquanto o grupo não estiver configurado,
// os administradores do sistema (que também podem aprovar)
async function aprovadoresDeBaixa() {
  const dir = await usuariosComPapel('diretoria');
  if (dir.length) return dir;
  const r = await query("SELECT id FROM usuarios WHERE ativo = true AND perfil = 'admin'");
  return r.rows.map(x => x.id);
}

// Envia o aviso a cada usuário (sem repetir e sem avisar quem fez a ação)
async function avisar(usuarios, { titulo, mensagem, link = null }, { exceto = null } = {}) {
  const ids = [...new Set((usuarios || []).map(Number).filter(n => Number.isInteger(n) && n > 0))]
    .filter(id => id !== exceto);
  if (!ids.length) return 0;
  const NotificacaoController = require('../../controllers/NotificacaoController');
  const texto = link ? `${mensagem}\n\nAcesse: ${link}` : mensagem;
  try {
    await NotificacaoController.criarParaUsuarios({ titulo, mensagem: texto, tipo: 'sistema' }, ids);
  } catch (err) {
    console.error('Patrimônio: aviso não enviado:', err.message);
  }
  return ids.length;
}

// Garantias que vencem nos próximos 30 dias: avisa o Patrimônio e os gestores
// da unidade uma única vez por bem (garantia_avisada_em). Rodado pelo
// agendador do servidor uma vez por dia.
async function avisarGarantias() {
  const r = await query(
    `UPDATE patrimonio_bens b SET garantia_avisada_em = CURRENT_DATE
      WHERE b.garantia_ate BETWEEN CURRENT_DATE AND CURRENT_DATE + 30
        AND b.situacao NOT IN ('baixado', 'cancelado')
        AND (b.garantia_avisada_em IS NULL OR b.garantia_avisada_em < b.garantia_ate - 30)
      RETURNING b.id, b.plaqueta, b.descricao, b.unidade_id, to_char(b.garantia_ate, 'DD/MM/YYYY') AS garantia`
  );
  if (!r.rows.length) return 0;
  const patrimonio = await usuariosComPapel('patrimonio');
  const porUnidade = new Map();
  for (const b of r.rows) {
    if (!porUnidade.has(b.unidade_id)) porUnidade.set(b.unidade_id, []);
    porUnidade.get(b.unidade_id).push(b);
  }
  for (const [unidadeId, bens] of porUnidade) {
    const gestores = await gestoresDaUnidade(unidadeId);
    const lista = bens.slice(0, 10).map(b => `${b.plaqueta} — ${b.descricao} (até ${b.garantia})`).join('\n');
    await avisar([...patrimonio, ...gestores], {
      titulo: bens.length === 1 ? 'Garantia vencendo' : `${bens.length} garantias vencendo`,
      mensagem: `Garantia vence nos próximos 30 dias:\n${lista}${bens.length > 10 ? '\n…' : ''}`,
      link: '/patrimonio/bens?garantia=30',
    });
  }
  return r.rows.length;
}

module.exports = { gestoresDaUnidade, usuariosComPapel, aprovadoresDeBaixa, avisar, avisarGarantias };
