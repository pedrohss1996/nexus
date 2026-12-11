// Patrimônio: inventário pelo QR code (fase 3)
//
// Abertura e encerramento pelo setor de Patrimônio; a conferência é feita
// pela comissão no celular (/patrimonio/inventarios/:id/conferir), lendo o QR
// code da etiqueta com a câmera ou digitando a plaqueta.

const fs = require('fs');
const path = require('path');
const regras = require('../services/patrimonio/regras');
const Bens = require('../services/patrimonio/bens');
const Inv = require('../services/patrimonio/inventarios');
const Termos = require('../services/patrimonio/termos');
const Avisos = require('../services/patrimonio/avisos');
const PC = require('./PatrimonioController');
const { query } = require('../config/database');
const { esperaJson } = require('../utils/requestType');
const { destinoSeguro } = require('../utils/destinoSeguro');

const { ErroPatrimonio } = regras;
const { comum, negar } = PC;
const db0 = { query };
const DIR_INV = path.join(PC.DIR_PUBLICO, 'patrimonio-inv');

function ator(req) {
  return { ctx: req.ctxPat, usuarioId: req.user.id, ip: req.ip };
}

function mensagemDeErro(err) {
  if (err instanceof ErroPatrimonio) return err.message;
  if (err && err.code === '23505') return 'A unidade já tem um inventário aberto.';
  if (err && err.code === 'P0001') return err.message;
  return null;
}

// Foto enviada na conferência (upload.single → req.file): vai para
// uploads/patrimonio-inv/<id>/
function descartarFoto(req) {
  if (req.file && req.file.path) fs.promises.unlink(req.file.path).catch(() => {});
}

async function guardarFoto(req, invId) {
  const f = req.file;
  if (!f) return null;
  if (!PC.ehImagem(f)) throw new ErroPatrimonio('A foto precisa ser uma imagem (JPG, PNG ou WebP).');
  const destino = path.join(DIR_INV, String(invId));
  await fs.promises.mkdir(destino, { recursive: true });
  const nome = path.basename(f.path);
  await fs.promises.rename(f.path, path.join(destino, nome));
  return `uploads/patrimonio-inv/${invId}/${nome}`;
}

function naoEncontrado(req, res) {
  if (esperaJson(req)) return res.status(404).json({ success: false, message: 'Inventário não encontrado.' });
  return res.status(404).render('error', {
    status: 404, title: 'Inventário não encontrado - Nexus', message: 'Não encontramos este inventário, ou você não tem acesso a ele.', user: req.user,
  });
}

async function avisarTodos(req, avisos) {
  for (const a of avisos || []) await Avisos.avisar(a.para, a, { exceto: req.user.id });
}

class PatrimonioInventarioController {
  static async listar(req, res) {
    const ctx = req.ctxPat;
    const status = ['aberto', 'encerrado', 'cancelado'].includes(req.query.status) ? req.query.status : null;
    const lista = await Inv.listar(db0, ctx, { status });
    res.render('patrimonio/inventarios', comum(req, res, {
      title: 'Inventários - Patrimônio',
      secaoPatrimonio: 'inventarios',
      inventarios: lista,
      filtroStatus: status || '',
      meus: await Inv.abertosDaComissao(db0, req.user.id),
    }));
  }

  static async novo(req, res) {
    const ctx = req.ctxPat;
    if (!regras.podeGerenciarInventario(ctx)) return negar(req, res, 'Só o setor de Patrimônio abre inventários.');
    return PatrimonioInventarioController._renderNovo(req, res, { dados: { data_referencia: `${new Date().getFullYear()}-12-31` } });
  }

  static async _renderNovo(req, res, { dados, erro = null, status = 200 }) {
    const unidades = (await query(
      `SELECT u.id, u.nome,
              (SELECT COUNT(*)::int FROM patrimonio_bens b WHERE b.unidade_id = u.id AND b.situacao NOT IN ('baixado', 'cancelado', 'transito')) AS bens,
              (SELECT numero FROM patrimonio_inventarios i WHERE i.unidade_id = u.id AND i.status = 'aberto') AS aberto
         FROM unidades u WHERE u.ativo = true ORDER BY u.nome`
    )).rows;
    const unidadeId = regras.inteiro(dados.unidade_id);
    const pessoas = unidadeId ? await Bens.responsaveis(unidadeId) : [];
    let comissao = dados.comissao || [];
    if (!Array.isArray(comissao)) comissao = [comissao];
    res.status(status).render('patrimonio/inventario-novo', comum(req, res, {
      title: 'Abrir inventário - Patrimônio',
      secaoPatrimonio: 'inventarios',
      unidades,
      pessoas,
      dados: { ...dados, comissao: comissao.map(String) },
      erro,
    }));
  }

  static async criar(req, res) {
    const ctx = req.ctxPat;
    if (!regras.podeGerenciarInventario(ctx)) return negar(req, res, 'Só o setor de Patrimônio abre inventários.');
    let r;
    try {
      r = await Bens.transaction(db => Inv.abrir(db, ator(req), req.body));
    } catch (err) {
      const msg = mensagemDeErro(err);
      if (!msg) throw err;
      return PatrimonioInventarioController._renderNovo(req, res, { dados: req.body, erro: msg, status: 422 });
    }
    await avisarTodos(req, r.avisos);
    req.flash('success', `Inventário ${r.inv.numero} aberto. A comissão foi avisada; transferências da unidade ficam bloqueadas até o encerramento.`);
    res.redirect(`/patrimonio/inventarios/${r.inv.id}`);
  }

  static async _visivel(req) {
    const id = regras.inteiro(req.params.id);
    const inv = id ? await Inv.buscar(db0, id) : null;
    if (!inv || !(await Inv.podeVer(db0, req.ctxPat, inv))) return null;
    return inv;
  }

  static async detalhe(req, res) {
    const ctx = req.ctxPat;
    const inv = await PatrimonioInventarioController._visivel(req);
    if (!inv) return naoEncontrado(req, res);
    const filtro = ['pendentes', 'conferidos', 'diferentes'].includes(req.query.filtro) ? req.query.filtro : 'todos';
    const busca = regras.texto(req.query.busca, 60) || '';
    const [itens, achados, comissao, termos, ehComissao] = await Promise.all([
      Inv.itens(db0, inv.id, { filtro, busca }),
      Inv.achados(db0, inv.id),
      Inv.comissao(db0, inv.id),
      Termos.listar(db0, { inventarioId: inv.id }),
      Inv.ehComissao(db0, inv.id, req.user.id),
    ]);
    res.render('patrimonio/inventario', comum(req, res, {
      title: `${inv.numero} - Patrimônio`,
      secaoPatrimonio: 'inventarios',
      inv,
      itens,
      achados,
      comissao,
      termos: termos.map(t => ({ ...t, linkAssinar: t.assinatura && t.assinatura.token ? `/assinaturas-doc/assinar/${t.assinatura.token}` : null })),
      filtro,
      busca,
      pode: {
        conferir: inv.status === 'aberto' && ehComissao,
        gerenciar: inv.status === 'aberto' && regras.podeGerenciarInventario(ctx),
      },
    }));
  }

  // ── Conferência no celular ───────────────────────────────────────────────
  static async conferirPagina(req, res) {
    const inv = await PatrimonioInventarioController._visivel(req);
    if (!inv) return naoEncontrado(req, res);
    if (inv.status !== 'aberto') { req.flash('warning', `O inventário ${inv.numero} não está aberto.`); return res.redirect(`/patrimonio/inventarios/${inv.id}`); }
    if (!(await Inv.ehComissao(db0, inv.id, req.user.id))) return negar(req, res, 'Só a comissão designada confere os bens do inventário.');
    const [setores, recentes] = await Promise.all([
      Bens.setores(inv.unidade_id),
      query(
        `SELECT x.id, x.bem_id, b.plaqueta, b.descricao, s.nome AS setor_nome, x.conferido_em, (x.setor_encontrado_id <> x.setor_esperado_id) AS outro_setor
           FROM patrimonio_inventario_itens x JOIN patrimonio_bens b ON b.id = x.bem_id JOIN patrimonio_setores s ON s.id = x.setor_encontrado_id
          WHERE x.inventario_id = $1 AND x.conferido_em IS NOT NULL ORDER BY x.conferido_em DESC LIMIT 15`, [inv.id]
      ),
    ]);
    res.render('patrimonio/inventario-conferir', comum(req, res, {
      title: `Conferir ${inv.numero}`,
      secaoPatrimonio: 'inventarios',
      inv,
      setores,
      recentes: recentes.rows,
      plaquetaInicial: regras.texto(req.query.plaqueta, 60) || '',
    }));
  }

  static async conferir(req, res) {
    const id = regras.inteiro(req.params.id);
    const json = esperaJson(req);
    let r;
    let foto = null;
    try {
      r = await Bens.transaction(async (db) => {
        foto = await guardarFoto(req, id);
        return Inv.conferir(db, ator(req), id, { ...req.body, foto_caminho: foto });
      });
    } catch (err) {
      descartarFoto(req);
      if (foto) fs.promises.unlink(path.join(PC.DIR_PUBLICO, '..', foto)).catch(() => {});
      const msg = mensagemDeErro(err);
      if (!msg) throw err;
      if (json) return res.status(422).json({ success: false, message: msg });
      req.flash('error', msg);
      return res.redirect(`/patrimonio/inventarios/${id}/conferir`);
    }
    const progresso = (await query(
      'SELECT COUNT(*)::int AS total, COUNT(conferido_em)::int AS conferidos FROM patrimonio_inventario_itens WHERE inventario_id = $1', [id]
    )).rows[0];
    let mensagem;
    if (r.resultado === 'conferido') mensagem = r.jaConferido ? `${r.bem.plaqueta}: conferência atualizada.` : `${r.bem.plaqueta} conferido.`;
    else if (r.resultado === 'fora') mensagem = `${r.bem.plaqueta} é de ${r.bem.unidade_nome}, não deste inventário. Registre como achado de outra unidade.`;
    else mensagem = 'Plaqueta não encontrada no sistema. Se o bem está aqui, registre como "bem sem registro".';
    if (json) {
      return res.json({
        success: true,
        resultado: r.resultado,
        mensagem,
        jaConferido: !!r.jaConferido,
        bem: r.bem ? { id: r.bem.id, plaqueta: r.bem.plaqueta, descricao: r.bem.descricao, unidade_nome: r.bem.unidade_nome } : null,
        item: r.item ? { id: r.item.id, setor_esperado_id: r.item.setor_esperado_id, setor_encontrado_id: r.item.setor_encontrado_id, estado_esperado: r.item.estado_esperado, estado_encontrado: r.item.estado_encontrado } : null,
        progresso,
      });
    }
    req.flash(r.resultado === 'conferido' ? 'success' : 'warning', mensagem);
    res.redirect(`/patrimonio/inventarios/${id}/conferir`);
  }

  static async desfazer(req, res) {
    const id = regras.inteiro(req.params.id);
    try {
      await Bens.transaction(db => Inv.desfazerConferencia(db, ator(req), id, req.params.itemId));
    } catch (err) {
      const msg = mensagemDeErro(err);
      if (!msg) throw err;
      if (esperaJson(req)) return res.status(422).json({ success: false, message: msg });
      req.flash('error', msg);
      return res.redirect(`/patrimonio/inventarios/${id}`);
    }
    if (esperaJson(req)) return res.json({ success: true });
    req.flash('success', 'Conferência desfeita: o bem voltou para os pendentes.');
    res.redirect(destinoSeguro(req.body.voltar) || `/patrimonio/inventarios/${id}`);
  }

  static async registrarAchado(req, res) {
    const id = regras.inteiro(req.params.id);
    const json = esperaJson(req);
    let r;
    let foto = null;
    try {
      r = await Bens.transaction(async (db) => {
        foto = await guardarFoto(req, id);
        return Inv.registrarAchado(db, ator(req), id, { ...req.body, foto_caminho: foto });
      });
    } catch (err) {
      descartarFoto(req);
      if (foto) fs.promises.unlink(path.join(PC.DIR_PUBLICO, '..', foto)).catch(() => {});
      const msg = mensagemDeErro(err);
      if (!msg) throw err;
      if (json) return res.status(422).json({ success: false, message: msg });
      req.flash('error', msg);
      return res.redirect(`/patrimonio/inventarios/${id}/conferir`);
    }
    const mensagem = r.achado.tipo === 'outra_unidade' ? 'Bem de outra unidade registrado nos achados.' : 'Bem sem registro anotado nos achados.';
    if (json) return res.json({ success: true, mensagem, achado: { id: r.achado.id } });
    req.flash('success', mensagem);
    res.redirect(`/patrimonio/inventarios/${id}/conferir`);
  }

  static async removerAchado(req, res) {
    const id = regras.inteiro(req.params.id);
    try {
      await Bens.transaction(db => Inv.removerAchado(db, ator(req), id, req.params.achadoId));
    } catch (err) {
      const msg = mensagemDeErro(err);
      if (!msg) throw err;
      req.flash('error', msg);
      return res.redirect(`/patrimonio/inventarios/${id}#achados`);
    }
    req.flash('success', 'Achado retirado.');
    res.redirect(`/patrimonio/inventarios/${id}#achados`);
  }

  // ── Encerramento e cancelamento ──────────────────────────────────────────
  static async encerrar(req, res) {
    const id = regras.inteiro(req.params.id);
    if (!regras.podeGerenciarInventario(req.ctxPat)) return negar(req, res, 'Só o setor de Patrimônio encerra inventários.');
    let r;
    try {
      r = await Bens.transaction(db => Inv.encerrar(db, ator(req), id, {
        regularizarSetores: req.body.regularizar_setores === '1',
        termosResponsabilidade: req.body.termos_responsabilidade === '1',
      }));
    } catch (err) {
      const msg = mensagemDeErro(err);
      if (!msg) throw err;
      req.flash('error', msg);
      return res.redirect(`/patrimonio/inventarios/${id}`);
    }
    await avisarTodos(req, r.avisos);
    for (const t of r.termos) {
      try { await Termos.avisar(t); } catch (err) { console.error('Patrimônio: aviso de assinatura não enviado:', err.message); }
    }
    const s = r.resumo;
    req.flash('success', `${r.inv.numero} encerrado: ${s.conferidos} de ${s.esperados} conferidos, ${s.naoLocalizados} não localizados, ${s.achados} achados. Relatório enviado para assinatura da comissão e do gestor${r.termos.length > 1 ? ` (+ ${r.termos.length - 1} termos de responsabilidade)` : ''}.`);
    res.redirect(`/patrimonio/inventarios/${id}`);
  }

  static async cancelar(req, res) {
    const id = regras.inteiro(req.params.id);
    if (!regras.podeGerenciarInventario(req.ctxPat)) return negar(req, res, 'Só o setor de Patrimônio cancela inventários.');
    try {
      await Bens.transaction(db => Inv.cancelar(db, ator(req), id, req.body.motivo));
    } catch (err) {
      const msg = mensagemDeErro(err);
      if (!msg) throw err;
      req.flash('error', msg);
      return res.redirect(`/patrimonio/inventarios/${id}`);
    }
    req.flash('success', 'Inventário cancelado. As transferências da unidade foram liberadas; os bens não foram alterados.');
    res.redirect(`/patrimonio/inventarios/${id}`);
  }

  // Pessoas com acesso à unidade (comissão e gestor no formulário de abertura)
  static async apiPessoas(req, res) {
    if (!regras.podeGerenciarInventario(req.ctxPat)) return res.status(403).json({ success: false });
    const id = regras.inteiro(req.query.unidade_id);
    const pessoas = id ? await Bens.responsaveis(id) : [];
    res.json({ success: true, pessoas: pessoas.map(p => ({ id: p.id, nome: p.nome, cargo: p.cargo })) });
  }
}

// Leitor de QR code (jsQR, Apache-2.0) servido do node_modules
PatrimonioInventarioController.jsqr = (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=604800');
  res.type('application/javascript');
  res.sendFile(require.resolve('jsqr/dist/jsQR.js'));
};

module.exports = PatrimonioInventarioController;
