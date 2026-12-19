const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { criarUpload } = require('../utils/upload');
const ProcessoController = require('../controllers/ProcessoController');
const { requireRole } = require('../middlewares/authMiddleware');
const autorizarDecisao = require('../middlewares/autorizarDecisao');

const uploadDir = path.join(__dirname, '..', 'public', 'uploads', 'processos');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

// Extensão e mimetype validados juntos; gravado com nome aleatório (utils/upload.js)
const uploadProcessos = criarUpload({
  destino: uploadDir,
  maxMB: 15,
  mensagem: 'Tipo de arquivo não permitido. Use PDF, DOC, XLS, ODT/ODS, CSV, TXT, imagens ou ZIP.',
});

// Abrir processo é fluxo do dia a dia: liberado a qualquer usuário autenticado.
// Aprovar, rejeitar e excluir são atos de decisão — restritos a admin/gestor.
const podeDecidir = requireRole(['admin', 'gestor']);

// Rotas de processos
router.get('/', ProcessoController.index);
// Caixa de tarefas — antes de /:id para nao ser capturada como id
router.get('/tarefas', ProcessoController.minhasTarefas);
router.get('/novo', ProcessoController.create);
router.post('/', uploadProcessos.array('anexos', 10), ProcessoController.store);
router.get('/:id', ProcessoController.show);
router.get('/:id/editar', ProcessoController.edit);
router.put('/:id', ProcessoController.update);
// Formulário HTML não envia PUT: o form de edição usa POST
router.post('/:id', ProcessoController.update);
router.post('/:id/excluir', podeDecidir, ProcessoController.destroy);
// Anexos depois de criado (multipart: o token CSRF vai na query, ?_csrf=)
router.post('/:id/anexos', (req, res, next) => {
  uploadProcessos.array('anexos', 10)(req, res, (err) => {
    if (!err) return next();
    // Tipo não permitido, arquivo grande demais etc.: volta à aba com o motivo
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Arquivo maior que 15 MB.'
      : err.code === 'LIMIT_UNEXPECTED_FILE' ? 'Envie no máximo 10 arquivos por vez.'
      : (err.message || 'Não foi possível enviar o arquivo.');
    if (req.flash) req.flash('error', msg);
    return res.redirect(`/processos/${encodeURIComponent(req.params.id)}#anexos`);
  });
}, ProcessoController.anexar);
router.post('/:id/anexos/:anexoId/remover', ProcessoController.removerAnexo);
router.post('/:id/anexos/ordem', ProcessoController.reordenarAnexos);
// Arquivo único com os anexos na ordem da tela: PDF (juntado) ou ZIP
router.get('/:id/anexos/:formato(pdf|zip)', ProcessoController.baixarAnexos);
// Processo com fluxo que ficou sem etapa atual (a checagem de admin é do motor)
router.post('/:id/reiniciar-fluxo', requireRole(['admin']), ProcessoController.reiniciarFluxo);
router.delete('/:id', podeDecidir, ProcessoController.destroy);
// Com fluxo ativo a autorização é do grupo dono da etapa (resolvida no motor);
// sem fluxo, cai na regra de perfil. Ver middlewares/autorizarDecisao.js.
router.post('/:id/aprovar', autorizarDecisao, ProcessoController.aprovar);
router.post('/:id/rejeitar', autorizarDecisao, ProcessoController.rejeitar);
// Etapas de formulário/execução: concluir sem decisão de aprovação
router.post('/:id/concluir-etapa', autorizarDecisao, ProcessoController.concluirEtapa);

module.exports = router;
