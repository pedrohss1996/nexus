// Patrimônio: movimentações, termos e ocorrências (fase 2)
//
// Telas e ações sobre services/patrimonio/movimentacoes.js. Toda gravação
// roda numa transação; avisos e pedidos de assinatura saem depois do COMMIT.

const fs = require('fs');
const path = require('path');
const regras = require('../services/patrimonio/regras');
const acesso = require('../services/patrimonio/acesso');
const Bens = require('../services/patrimonio/bens');
const Mov = require('../services/patrimonio/movimentacoes');
const Termos = require('../services/patrimonio/termos');
const Avisos = require('../services/patrimonio/avisos');
const PC = require('./PatrimonioController');
const { lerPaginacao, montarMeta } = require('../utils/paginacao');
const { query } = require('../config/database');

const { ErroPatrimonio } = regras;
const { comum, negar } = PC;

const DIR_MOV = path.join(PC.DIR_PUBLICO, 'patrimonio-mov');
const db0 = { query };

function ator(req) {
  return { ctx: req.ctxPat, usuarioId: req.user.id, ip: req.ip };
}

// Erros de regra (e do gatilho "bem já está em outra movimentação") viram
// mensagem para o usuário; o resto sobe para o tratador global.
function mensagemDeErro(err) {
  if (err instanceof ErroPatrimonio) return err.message;
  if (err && err.code === 'P0001') return err.message;
  return null;
}

// Avisos e assinaturas: falha aqui não desfaz a operação já gravada
async function aplicarEfeitos(req, efeitos) {
  if (!efeitos) return;
  for (const a of efeitos.avisos || []) {
    await Avisos.avisar(a.para, a, { exceto: req.user.id });
  }
  for (const t of efeitos.termos || []) {
    if (!t) continue;
    try { await Termos.avisar(t); } catch (err) { console.error('Patrimônio: aviso de assinatura não enviado:', err.message); }
  }
}

function textoTermos(efeitos) {
  const t = ((efeitos && efeitos.termos) || []).filter(Boolean);
  if (!t.length) return '';
  return ` ${t.length === 1 ? `Termo ${t[0].termo.numero} gerado` : `${t.length} termos gerados`} e enviado${t.length === 1 ? '' : 's'} para assinatura.`;
}

function lerIds(v) {
  const bruto = Array.isArray(v) ? v : String(v || '').split(',');
  return [...new Set(bruto.map(regras.inteiro).filter(Boolean))].slice(0, regras.MAX_LOTE);
}

// Arquivos enviados no formulário (campo "anexo_<tipo>")
function anexosDoForm(req) {
  return PC.arquivosEnviados(req).map(f => {
    const tipo = String(f.fieldname || '').replace(/^anexo_/, '');
    return { tipo: regras.TIPOS_ARQ_MOV[tipo] ? tipo : 'outro', nome: f.originalname, tamanho: f.size, origem: f.path };
  });
}

// Move os anexos para uploads/patrimonio-mov/<id>/ e grava os registros
async function guardarAnexos(db, movId, anexos, usuarioId) {
  if (!anexos.length) return [];
  const destino = path.join(DIR_MOV, String(movId));
  await fs.promises.mkdir(destino, { recursive: true });
  const lista = [];
  for (const a of anexos) {
    const nome = path.basename(a.origem);
    await fs.promises.rename(a.origem, path.join(destino, nome));
    lista.push({ tipo: a.tipo, nome: a.nome, tamanho: a.tamanho, caminho: `uploads/patrimonio-mov/${movId}/${nome}` });
  }
  await Mov.gravarArquivos(db, movId, lista, usuarioId);
  return lista;
}

const LINK_ASSINAR = (t) => (t.assinatura && t.assinatura.token ? `/assinaturas-doc/assinar/${t.assinatura.token}` : null);
const LINK_PDF = (t) => (t.assinatura && t.assinatura.token && t.assinatura.status === 'assinado' ? `/assinaturas-doc/pdf-assinado/${t.assinatura.token}` : null);

class PatrimonioMovController {
  // ── Lista ────────────────────────────────────────────────────────────────
  static async listar(req, res) {
    const ctx = req.ctxPat;
    const filtros = {
      tipo: regras.TIPOS_MOV[req.query.tipo] ? req.query.tipo : '',
      status: req.query.status === 'abertas' || regras.STATUS_MOV[req.query.status] ? req.query.status : (req.query.status === 'todas' ? 'todas' : ''),
      unidade_id: regras.inteiro(req.query.unidade_id) || '',
      busca: regras.texto(req.query.busca, 100) || '',
    };
    const pag = lerPaginacao(req, { padrao: 50 });
    const [linhas, unidades, pendencias] = await Promise.all([
      Mov.listar(db0, { ...filtros, status: filtros.status === 'todas' ? '' : filtros.status }, ctx, pag),
      acesso.unidadesVisiveis(ctx),
      Mov.pendenciasDoUsuario(db0, ctx),
    ]);
    const { itens, meta } = montarMeta(pag, linhas, '/patrimonio/movimentacoes', filtros);
    res.render('patrimonio/movimentacoes', comum(req, res, {
      title: 'Movimentações - Patrimônio',
      secaoPatrimonio: 'movimentacoes',
      movs: itens,
      meta,
      filtros,
      unidades,
      pendencias,
    }));
  }

  // ── Nova movimentação ────────────────────────────────────────────────────
  static async nova(req, res) {
    const ctx = req.ctxPat;
    const tipo = regras.TIPOS_MOV[req.query.tipo] ? req.query.tipo : 'transferencia';
    const ids = lerIds(req.query.ids || req.query.id);
    if (!ids.length) {
      req.flash('warning', 'Escolha os bens na lista (caixas de seleção) ou abra a ficha do bem para pedir a movimentação.');
      return res.redirect('/patrimonio/bens');
    }
    const bens = (await Bens.bensDetalhados(db0, ids)).filter(b => regras.podeVerBem(ctx, b));
    if (!bens.length) return PC.naoEncontrado(req, res);
    return PatrimonioMovController._renderNova(req, res, { tipo, bens, dados: {}, erro: null });
  }

  static async _renderNova(req, res, { tipo, bens, dados, erro, status = 200 }) {
    const ctx = req.ctxPat;
    const unidadesOrigem = [...new Set(bens.map(b => b.unidade_id))];
    const origem = unidadesOrigem[0];
    const avisosBens = [];
    if (unidadesOrigem.length > 1) avisosBens.push('Os bens escolhidos são de unidades diferentes: faça uma movimentação por unidade.');
    for (const b of bens) {
      if (!regras.podeSolicitar(ctx, b, tipo)) avisosBens.push(`${b.plaqueta}: você não pode pedir ${regras.TIPOS_MOV[tipo].toLowerCase()} para este bem.`);
      const bloq = regras.bloqueioMovimentacao(b, tipo);
      if (bloq) avisosBens.push(bloq);
    }
    const [opcoes, unidades, fornecedores] = await Promise.all([
      Bens.opcoesUnidade(origem),
      query('SELECT id, nome FROM unidades WHERE ativo = true ORDER BY nome'),
      tipo === 'manutencao' ? Bens.fornecedores() : [],
    ]);
    const parceria = bens.some(b => b.origem_recurso !== 'proprio');
    res.status(status).render('patrimonio/movimentacao-nova', comum(req, res, {
      title: `${regras.TIPOS_MOV[tipo]} - Patrimônio`,
      secaoPatrimonio: 'movimentacoes',
      tipo,
      bens,
      origem,
      opcoes,
      unidadesDestino: unidades.rows.filter(u => u.id !== origem),
      fornecedores,
      parceria,
      avisosBens,
      dados,
      erro,
      hoje: new Date().toISOString().slice(0, 10),
      docsBaixa: Object.fromEntries(Object.keys(regras.MOTIVOS_BAIXA).map(m => [m, regras.documentosFaltantesBaixa(m, [], parceria)])),
    }));
  }

  static async criar(req, res) {
    const ctx = req.ctxPat;
    const tipo = regras.TIPOS_MOV[req.body.tipo] ? req.body.tipo : null;
    const ids = lerIds(req.body.ids);
    const anexos = anexosDoForm(req);
    if (!tipo || !ids.length) {
      PC.descartarEnviados(req);
      req.flash('error', 'Pedido incompleto: escolha o tipo e os bens.');
      return res.redirect('/patrimonio/bens');
    }
    let resultado;
    let movId = null;
    try {
      resultado = await Bens.transaction(async (db) => {
        const r = await Mov.solicitar(db, ator(req), tipo, ids, req.body, anexos);
        movId = r.mov.id;
        await guardarAnexos(db, r.mov.id, anexos, req.user.id);
        return r;
      });
    } catch (err) {
      PC.descartarEnviados(req);
      if (movId) fs.promises.rm(path.join(DIR_MOV, String(movId)), { recursive: true, force: true }).catch(() => {});
      const msg = mensagemDeErro(err);
      if (!msg) throw err;
      const bens = (await Bens.bensDetalhados(db0, ids)).filter(b => regras.podeVerBem(ctx, b));
      if (!bens.length) return PC.naoEncontrado(req, res);
      return PatrimonioMovController._renderNova(req, res, { tipo, bens, dados: req.body, erro: msg, status: 422 });
    }
    await aplicarEfeitos(req, resultado.efeitos);
    const atual = await Mov.buscar(db0, resultado.mov.id);
    const situacao = {
      solicitada: 'enviado para aprovação',
      aguardando_patrimonio: 'aprovado na origem; aguarda o aceite do Patrimônio (bem de parceria)',
      em_transito: 'aprovado: os bens estão em trânsito até o recebimento no destino',
      em_andamento: 'registrado: os bens saíram da unidade',
      concluida: 'registrado e concluído',
    }[atual.status] || regras.STATUS_MOV[atual.status];
    req.flash('success', `${atual.numero}: ${regras.TIPOS_MOV[atual.tipo]} ${situacao}.${textoTermos(resultado.efeitos)}`);
    res.redirect(`/patrimonio/movimentacoes/${atual.id}`);
  }

  // ── Detalhe ──────────────────────────────────────────────────────────────
  static async _movVisivel(req) {
    const id = regras.inteiro(req.params.id);
    if (!id) return null;
    const mov = await Mov.buscar(db0, id);
    if (!mov || !(await Mov.podeVer(db0, req.ctxPat, id))) return null;
    return mov;
  }

  static async detalhe(req, res) {
    const ctx = req.ctxPat;
    const mov = await PatrimonioMovController._movVisivel(req);
    if (!mov) return naoEncontradaMov(req, res);
    const [itens, arquivos, termos] = await Promise.all([
      Mov.itens(db0, mov.id),
      Mov.arquivos(db0, mov.id),
      Termos.listar(db0, { movimentacaoId: mov.id }),
    ]);
    const pode = {
      decidir: Mov.quemDecide(ctx, mov),
      receber: Mov.podeReceber(ctx, mov),
      retorno: Mov.podeRegistrarRetorno(ctx, mov),
      cancelar: Mov.podeCancelar(ctx, mov),
      anexar: mov.status === 'solicitada' && (mov.solicitado_por === ctx.userId || ctx.podeCadastrar || Mov.quemDecide(ctx, mov)),
    };
    const destino = pode.receber ? await Bens.opcoesUnidade(mov.unidade_destino_id) : null;
    const parceria = itens.some(i => i.origem_recurso !== 'proprio');
    const faltam = mov.tipo === 'baixa' ? regras.documentosFaltantesBaixa(mov.motivo_baixa, arquivos.map(a => a.tipo), parceria) : [];
    res.render('patrimonio/movimentacao', comum(req, res, {
      title: `${mov.numero} - Patrimônio`,
      secaoPatrimonio: 'movimentacoes',
      mov,
      itens,
      arquivos,
      termos: termos.map(t => ({ ...t, linkAssinar: LINK_ASSINAR(t), linkPdf: LINK_PDF(t) })),
      pode,
      destino,
      parceria,
      faltam,
      hoje: new Date().toISOString().slice(0, 10),
    }));
  }

  // ── Decisões ─────────────────────────────────────────────────────────────
  static async _acao(req, res, fn, sucesso) {
    const id = regras.inteiro(req.params.id);
    const voltar = `/patrimonio/movimentacoes/${id}`;
    if (!id || !(await Mov.podeVer(db0, req.ctxPat, id))) return naoEncontradaMov(req, res);
    let r;
    try {
      r = await Bens.transaction(db => fn(db, id));
    } catch (err) {
      const msg = mensagemDeErro(err);
      if (!msg) throw err;
      req.flash('error', msg);
      return res.redirect(voltar);
    }
    await aplicarEfeitos(req, r.efeitos);
    req.flash('success', `${typeof sucesso === 'function' ? sucesso(r) : sucesso}${textoTermos(r.efeitos)}`);
    res.redirect(voltar);
  }

  static aprovar(req, res) {
    return PatrimonioMovController._acao(req, res, (db, id) => Mov.aprovar(db, ator(req), id, req.body.obs), (r) => `${r.mov.numero}: etapa aprovada.`);
  }

  static reprovar(req, res) {
    return PatrimonioMovController._acao(req, res, (db, id) => Mov.reprovar(db, ator(req), id, req.body.motivo), (r) => `${r.mov.numero} reprovada. Quem pediu foi avisado.`);
  }

  static cancelar(req, res) {
    return PatrimonioMovController._acao(req, res, (db, id) => Mov.cancelar(db, ator(req), id), (r) => `${r.mov.numero} cancelada.`);
  }

  static receber(req, res) {
    return PatrimonioMovController._acao(req, res, (db, id) => Mov.receber(db, ator(req), id, req.body), (r) => `${r.mov.numero}: recebimento confirmado. Unidade, setor, responsável e centro de custo dos bens foram atualizados.`);
  }

  static recusar(req, res) {
    return PatrimonioMovController._acao(req, res, (db, id) => Mov.recusar(db, ator(req), id, req.body.motivo), (r) => `${r.mov.numero}: recebimento recusado. Os bens voltaram para a origem.`);
  }

  static retorno(req, res) {
    return PatrimonioMovController._acao(req, res, (db, id) => Mov.registrarRetorno(db, ator(req), id, req.body), (r) => `${r.mov.numero}: retorno registrado. Os bens voltaram a ativo.`);
  }

  // Anexos depois do pedido (ex.: autorização do concedente que chegou depois)
  static async anexar(req, res) {
    const ctx = req.ctxPat;
    const id = regras.inteiro(req.params.id);
    const voltar = `/patrimonio/movimentacoes/${id}`;
    const mov = id ? await Mov.buscar(db0, id) : null;
    const anexos = anexosDoForm(req);
    if (!mov || !(await Mov.podeVer(db0, ctx, id))) { PC.descartarEnviados(req); return naoEncontradaMov(req, res); }
    const pode = mov.status === 'solicitada' && (mov.solicitado_por === ctx.userId || ctx.podeCadastrar || Mov.quemDecide(ctx, mov));
    if (!pode) { PC.descartarEnviados(req); return negar(req, res, 'Só quem pediu, o Patrimônio ou quem aprova anexa documentos, e só antes da decisão.'); }
    if (!anexos.length) { req.flash('error', 'Escolha o arquivo.'); return res.redirect(voltar); }
    await Bens.transaction(async (db) => {
      const lista = await guardarAnexos(db, mov.id, anexos, req.user.id);
      const itens = await Mov.itens(db, mov.id);
      for (const i of itens) {
        await Bens.registrar(db, { bemId: i.bem_id, evento: 'anexo', usuarioId: req.user.id, ip: req.ip, descricao: `${mov.numero}: anexado ${lista.map(a => regras.TIPOS_ARQ_MOV[a.tipo]).join(', ')}.` });
      }
    });
    req.flash('success', anexos.length === 1 ? 'Documento anexado.' : `${anexos.length} documentos anexados.`);
    res.redirect(voltar);
  }

  // Setores, responsáveis e centros de custo de uma unidade (destino da transferência)
  static async apiDestino(req, res) {
    const id = regras.inteiro(req.query.unidade_id);
    if (!id) return res.json({ success: true, setores: [], responsaveis: [], centros: [] });
    const un = (await query('SELECT 1 FROM unidades WHERE id = $1 AND ativo = true', [id])).rows[0];
    if (!un) return res.status(404).json({ success: false });
    const o = await Bens.opcoesUnidade(id);
    res.json({
      success: true,
      setores: o.setores.map(s => ({ id: s.id, nome: s.nome })),
      responsaveis: o.responsaveis.map(r => ({ id: r.id, nome: r.nome, cargo: r.cargo })),
      centros: o.centros.map(c => ({ id: c.id, nome: c.codigo ? `${c.codigo} — ${c.nome}` : c.nome })),
    });
  }

  // ── Termos ───────────────────────────────────────────────────────────────
  static async termos(req, res) {
    const ctx = req.ctxPat;
    let lista;
    if (ctx.verTudo) {
      lista = await Termos.listar(db0, { limite: 300 });
    } else {
      const [daUnidade, meus] = await Promise.all([
        ctx.unidadesGestor.size ? Termos.listar(db0, { unidadeIds: [...ctx.unidadesGestor], limite: 300 }) : [],
        Termos.listar(db0, { responsavelId: ctx.userId, limite: 300 }),
      ]);
      const vistos = new Set();
      lista = [...daUnidade, ...meus].filter(t => (vistos.has(t.id) ? false : vistos.add(t.id)))
        .sort((a, b) => new Date(b.criado_em) - new Date(a.criado_em));
    }
    const tipo = regras.TIPOS_TERMO[req.query.tipo] ? req.query.tipo : '';
    const situacao = ['pendente', 'assinado'].includes(req.query.situacao) ? req.query.situacao : '';
    if (tipo) lista = lista.filter(t => t.tipo === tipo);
    if (situacao) lista = lista.filter(t => (t.assinatura && t.assinatura.status === 'assinado' ? 'assinado' : 'pendente') === situacao);
    res.render('patrimonio/termos', comum(req, res, {
      title: 'Termos - Patrimônio',
      secaoPatrimonio: 'termos',
      termos: lista.map(t => ({ ...t, linkAssinar: LINK_ASSINAR(t), linkPdf: LINK_PDF(t) })),
      filtros: { tipo, situacao },
    }));
  }

  // Termo de responsabilidade emitido pela ficha: só do bem, ou de todos os
  // bens do responsável na unidade
  static async emitirResponsabilidade(req, res) {
    const ctx = req.ctxPat;
    const bem = await Bens.buscarPorId(regras.inteiro(req.body.bem_id));
    if (!bem || !regras.podeVerBem(ctx, bem)) return PC.naoEncontrado(req, res);
    const voltar = `/patrimonio/bens/${encodeURIComponent(bem.plaqueta)}`;
    if (!regras.podeAprovarNaUnidade(ctx, bem.unidade_id)) return negar(req, res, 'Só o Patrimônio ou o gestor da unidade emite termos de responsabilidade.');
    if (regras.SITUACOES_INATIVAS.includes(bem.situacao)) { req.flash('error', 'Bem fora das listas ativas.'); return res.redirect(voltar); }
    const todos = req.body.modo === 'responsavel';
    const r = await Bens.transaction(async (db) => {
      let ids = [bem.id];
      if (todos) {
        ids = (await db.query(
          `SELECT id FROM patrimonio_bens WHERE responsavel_id = $1 AND unidade_id = $2 AND situacao NOT IN ('baixado', 'cancelado')
            ORDER BY plaqueta`, [bem.responsavel_id, bem.unidade_id]
        )).rows.map(x => x.id);
      }
      return Termos.responsabilidade(db, {
        responsavelId: bem.responsavel_id, unidadeId: bem.unidade_id, bemIds: ids, criadoPor: req.user.id, ip: req.ip,
        motivo: todos ? `Termo de todos os bens sob a guarda de ${bem.responsavel_nome} em ${bem.unidade_nome}.` : null,
      });
    });
    await aplicarEfeitos(req, { termos: [r] });
    req.flash('success', `Termo ${r.termo.numero} gerado e enviado para assinatura de ${bem.responsavel_nome}.`);
    res.redirect(`${voltar}#termos`);
  }

  // ── Ocorrência (botão da ficha / celular) ────────────────────────────────
  static async ocorrencia(req, res) {
    const ctx = req.ctxPat;
    const visivel = await PC._bemVisivel(req);
    if (!visivel) return PC.naoEncontrado(req, res);
    const voltar = `/patrimonio/bens/${encodeURIComponent(visivel.plaqueta)}`;
    if (!regras.podeRegistrarOcorrencia(ctx, visivel)) return negar(req, res);
    const tipo = regras.OCORRENCIAS[req.body.tipo] ? req.body.tipo : null;
    const descricao = regras.texto(req.body.descricao, 1000);
    if (!tipo || !descricao || descricao.length < 5) {
      req.flash('error', 'Escolha o tipo da ocorrência e descreva o que aconteceu.');
      return res.redirect(voltar);
    }
    const decide = regras.podeAprovarNaUnidade(ctx, visivel.unidade_id);
    let mudou = null;
    await Bens.transaction(async (db) => {
      const atual = (await db.query('SELECT * FROM patrimonio_bens WHERE id = $1 FOR UPDATE', [visivel.id])).rows[0];
      const texto = `${regras.OCORRENCIAS[tipo]}: ${descricao}`;
      // Patrimônio/gestor muda a situação; o responsável só registra e avisa
      if (decide && tipo === 'nao_localizado' && atual.situacao === 'ativo') mudou = 'nao_localizado';
      if (decide && tipo === 'localizado' && atual.situacao === 'nao_localizado') mudou = 'ativo';
      if (mudou) {
        await Bens.atualizarBem(db, atual, { situacao: mudou }, { usuarioId: req.user.id, ip: req.ip, evento: 'ocorrencia', descricao: texto });
      } else {
        await Bens.registrar(db, { bemId: atual.id, evento: 'ocorrencia', usuarioId: req.user.id, ip: req.ip, descricao: texto });
      }
    });
    const para = [...await Avisos.usuariosComPapel('patrimonio'), ...await Avisos.gestoresDaUnidade(visivel.unidade_id)];
    await Avisos.avisar(para, {
      titulo: `Ocorrência em ${visivel.plaqueta}: ${regras.OCORRENCIAS[tipo]}`,
      mensagem: `${visivel.descricao} (${visivel.unidade_nome} › ${visivel.setor_nome}): ${descricao}`,
      link: voltar,
    }, { exceto: req.user.id });
    req.flash('success', `Ocorrência registrada${mudou ? ` e situação alterada para "${regras.SITUACOES[mudou]}"` : ''}. O Patrimônio e o gestor da unidade foram avisados.`);
    res.redirect(voltar);
  }
}

function naoEncontradaMov(req, res) {
  return res.status(404).render('error', {
    status: 404,
    title: 'Movimentação não encontrada - Nexus',
    message: 'Não encontramos esta movimentação, ou você não tem acesso a ela.',
    user: req.user,
  });
}

PatrimonioMovController.DIR_MOV = DIR_MOV;
module.exports = PatrimonioMovController;
