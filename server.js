require('dotenv').config();
// Pastas de arquivos enviados no volume permanente (DADOS_DIR), antes de
// qualquer rota criar subpastas. Ver config/armazenamento.js.
require('./config/armazenamento').prepararArmazenamento();

// Validar segredos obrigatórios em produção
if (process.env.NODE_ENV === 'production') {
  const missing = ['JWT_SECRET', 'SESSION_SECRET'].filter(k => !process.env[k]);
  if (missing.length > 0) {
    console.error(`FATAL: Variáveis de ambiente obrigatórias não definidas: ${missing.join(', ')}`);
    process.exit(1);
  }
}

const express = require('express');

// Express 4 não encaminha ao errorHandler a rejeição de um handler async:
// ela vira unhandledRejection e o Node encerra o processo — um único erro numa
// rota (ex.: criar protocolo) derrubava o sistema inteiro para todos. Aqui a
// promise devolvida pelo handler tem o erro repassado a next(err). (Express 5
// faz isso nativamente; remover este bloco ao migrar.)
{
  const Layer = require('express/lib/router/layer');
  Layer.prototype.handle_request = function handle(req, res, next) {
    const fn = this.handle;
    if (fn.length > 3) return next();
    try {
      const r = fn(req, res, next);
      if (r && typeof r.catch === 'function') r.catch(next);
    } catch (err) {
      next(err);
    }
  };
}

// Rede de segurança para promises fora do ciclo de requisição (sockets,
// agendador): registra em vez de derrubar o servidor.
process.on('unhandledRejection', (err) => {
  console.error('❌ Promise rejeitada sem tratamento:', err);
});

const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const helmet = require('helmet');
const cors = require('cors');
const morgan = require('morgan');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const rateLimit = require('express-rate-limit');
const { pool } = require('./config/database');
const { jsonParaScript, sanitizarDocumento } = require('./utils/sanitizarHtml');

// Importar rotas
const authRoutes = require('./routes/authRoutes');
const apiRoutes = require('./routes/apiRoutes');
const dashboardRoutes = require('./routes/dashboardRoutes');
const processoRoutes = require('./routes/processoRoutes');
const documentoRoutes = require('./routes/documentoRoutes');
const fornecedorRoutes = require('./routes/fornecedorRoutes');
const fluxoRoutes = require('./routes/fluxoRoutes');
const documentoPDFRoutes = require('./routes/documentoPDFRoutes');
const uploadRoutes = require('./routes/uploadRoutes');
const protocoloRoutes = require('./routes/protocoloRoutes');
const tramitacaoRoutes = require('./routes/tramitacaoRoutes');
const grupoRoutes = require('./routes/grupoRoutes');
const unidadeRoutes = require('./routes/unidadeRoutes');
const usuarioRoutes = require('./routes/usuarioRoutes');
const contratoRoutes = require('./routes/contratoRoutes');
const assinaturaDocRoutes = require('./routes/assinaturaDocRoutes');
const assinaturaDigitalRoutes = require('./routes/assinaturaDigitalRoutes');
const assinaturaPublicaRoutes = require('./routes/assinaturaPublicaRoutes');
const centroCustoRoutes = require('./routes/centroCustoRoutes');
const notificacaoRoutes = require('./routes/notificacaoRoutes');
const patrimonioRoutes = require('./routes/patrimonioRoutes');
const NotificacaoController = require('./controllers/NotificacaoController');

// Importar middlewares
const errorHandler = require('./middlewares/errorHandler');
const { csrf } = require('./middlewares/csrf');
const { authenticateToken } = require('./middlewares/authMiddleware');
const loadUnidades = require('./middlewares/loadUnidades');

// Importar Socket.io handlers
const socketHandler = require('./sockets/socketHandler');

const app = express();

// Confiar no proxy reverso (Railway/Nginx/Heroku).
// Sem isto, req.ip devolve o IP do proxy: o rate limit passa a ser global
// (10 logins falhos derrubam o login de todos) e a auditoria grava IP errado.
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? 1));

// No Railway a requisição passa por mais de um proxy interno: o último item do
// X-Forwarded-For é um servidor da borda, não o cliente (a assinatura gravava
// o IP da borda). O Railway informa o IP do cliente em X-Real-IP
// (docs.railway.com/networking/public-networking/specs-and-limits). Fora do
// Railway, ou com USAR_X_REAL_IP=false, vale o trust proxy acima.
const net = require('net');
if (process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_PROJECT_ID) {
  if (process.env.USAR_X_REAL_IP !== 'false') {
    app.use((req, res, next) => {
      const real = String(req.headers['x-real-ip'] || '').trim();
      if (net.isIP(real)) Object.defineProperty(req, 'ip', { value: real, configurable: true, enumerable: true });
      next();
    });
  }
  // TEMPORÁRIO: confere se o X-Real-IP vem da borda (não do cliente). Remover.
  app.get('/_diag/ip', (req, res) => {
    res.set('Cache-Control', 'no-store').json({
      ip: req.ip, xRealIp: req.headers['x-real-ip'] || null, xff: req.headers['x-forwarded-for'] || null,
      remoto: req.socket && req.socket.remoteAddress,
    });
  });
}

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: process.env.SOCKET_CORS_ORIGIN || 'http://localhost:3000',
    methods: ['GET', 'POST'],
    credentials: true
  }
});

// Configuração de segurança
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://cdn.ckeditor.com", "https://ckeditor.com"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://cdn.ckeditor.com", "https://ckeditor.com", "https://cdn.jsdelivr.net"],
      imgSrc: ["'self'", "data:", "https:", "blob:", "http:"],
      fontSrc: ["'self'", "data:", "https://cdn.ckeditor.com", "https://ckeditor.com"],
      connectSrc: ["'self'", "https://cdn.ckeditor.com", "https://ckeditor.com"],
      formAction: ["'self'"],
      workerSrc: ["'self'", "blob:"],
    },
  },
}));

// Rate limiting geral para /api/
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutos
  max: 100,
  message: 'Muitas requisições deste IP, tente novamente mais tarde.'
});
app.use('/api/', limiter);

// Rate limiting estrito para login — protege contra brute-force
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutos
  max: 10, // máximo 10 tentativas por IP por janela
  message: 'Muitas tentativas de login. Aguarde 15 minutos e tente novamente.',
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true // só conta falhas
});
app.use('/auth/login', loginLimiter);

// Middlewares básicos
app.use(cors({
  origin: process.env.CORS_ORIGIN || 'http://localhost:3000',
  credentials: true
}));
app.use(compression());
app.use(morgan('combined'));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser());

// Session configuration
// Armazenada no PostgreSQL: o MemoryStore padrão vaza memória, perde todas as
// sessões a cada deploy e não funciona com múltiplas instâncias.
app.use(session({
  store: new pgSession({
    pool,
    tableName: 'user_sessions',
    createTableIfMissing: true,
    pruneSessionInterval: 60 * 60 // limpa sessões expiradas a cada hora
  }),
  name: 'dataflow.sid',
  secret: process.env.SESSION_SECRET || 'change-this-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 24 * 60 * 60 * 1000 // 24 horas
  }
}));

// Proteção CSRF — depois dos parsers de corpo e do cookie-parser, para poder
// ler _csrf do body, e antes de qualquer rota que altere estado.
app.use(csrf);

// Flash messages (usa session; req.flash() grava, res.locals.flash é lido na view)
// Só toca na sessão quando existe flash de fato: atribuir em toda requisição
// marcava a sessão como modificada, anulando o saveUninitialized:false e
// gravando uma linha no banco para cada visitante anônimo.
app.use((req, res, next) => {
  res.locals.flash = req.session.flash || {};
  if (req.session.flash) delete req.session.flash;
  req.flash = (type, message) => {
    if (!req.session.flash) req.session.flash = {};
    req.session.flash[type] = message;
  };
  next();
});

// Configuração de views (EJS)
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Serialização segura para blocos <script> nas views.
// JSON.stringify não escapa "</script>", então dados do banco contendo essa
// sequência quebrariam fora do bloco e virariam HTML executável.
app.use((req, res, next) => {
  res.locals.jsonSeguro = jsonParaScript;
  // Defesa em profundidade para os pontos que renderizam HTML cru: a escrita já
  // sanitiza, mas registros gravados antes desta mudança seguem no banco.
  res.locals.htmlSeguro = sanitizarDocumento;
  next();
});

// Arquivos estáticos com configuração de MIME types.
// Sem maxAge o Express envia "Cache-Control: public, max-age=0" e o browser
// revalida cada asset a cada navegação — um roundtrip por arquivo, mesmo quando
// nada mudou. Bibliotecas de terceiros ficam com cache longo; o CSS/JS próprio
// depende do ETag, que o Express já envia, para invalidar após um deploy.
const CACHE_LONGO = 30 * 24 * 60 * 60 * 1000; // 30 dias
const CACHE_CURTO = 60 * 60 * 1000;           // 1 hora

// Versão dos assets: hash do CSS gerado. As views pedem
// /css/output.css?v=<hash>, então um deploy com CSS novo muda o endereço e o
// navegador não reaproveita o arquivo antigo do cache (antes, por até 1 hora,
// a página nova aparecia com o CSS da versão anterior).
try {
  // CSS e o módulo do visualizador de PDF (importado com ?v= nas views)
  const hash = require('crypto').createHash('sha1');
  for (const arq of ['css/output.css', 'js/assinatura-pdf.mjs']) hash.update(require('fs').readFileSync(path.join(__dirname, 'public', arq)));
  app.locals.assetVersion = hash.digest('hex').slice(0, 10);
} catch (_) {
  app.locals.assetVersion = String(Date.now());
}

// Arquivos enviados por usuários (/uploads/...): exigem login e acesso à unidade
// dona do registro, e saem com nosniff/CSP — ver middlewares/servirUploads.js.
// Fica ANTES do express.static para que public/uploads nunca seja servido cru.
app.use('/uploads', authenticateToken, loadUnidades, require('./middlewares/servirUploads'));

// Diretórios dentro de public/ que guardam arquivos de usuários e não podem
// sair pelo estático sem checagem. O teste usa o caminho já decodificado e
// normalizado, como o serve-static faz: "/%75ploads/x" ou "//uploads\x" também
// caem aqui (e o mount acima não os pegaria).
const PRIVADOS_EM_PUBLIC = /^\/(uploads|documentos)(\/|$)/i;
function caminhoPrivadoEmPublic(req) {
  let p;
  try { p = decodeURIComponent(req.path); } catch (_) { return true; }
  p = path.posix.normalize('/' + p.replace(/\\/g, '/'));
  return PRIVADOS_EM_PUBLIC.test(p);
}

const servirPublic = express.static(path.join(__dirname, 'public'), {
  etag: true,
  lastModified: true,
  maxAge: CACHE_CURTO,
  setHeaders: (res, filePath) => {
    // Bibliotecas versionadas por diretório praticamente não mudam
    if (filePath.includes(`${path.sep}libs${path.sep}`) || filePath.includes(`${path.sep}imgs${path.sep}`)
        || filePath.includes(`${path.sep}fonts${path.sep}`)) {
      res.setHeader('Cache-Control', `public, max-age=${CACHE_LONGO / 1000}`);
    }
    if (filePath.endsWith('.css')) {
      res.setHeader('Content-Type', 'text/css');
    } else if (filePath.endsWith('.mjs')) {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    } else if (filePath.endsWith('.js')) {
      res.setHeader('Content-Type', 'application/javascript');
    } else if (filePath.endsWith('.png')) {
      res.setHeader('Content-Type', 'image/png');
    } else if (filePath.endsWith('.jpg') || filePath.endsWith('.jpeg')) {
      res.setHeader('Content-Type', 'image/jpeg');
    } else if (filePath.endsWith('.svg')) {
      res.setHeader('Content-Type', 'image/svg+xml');
    }
  }
});
// pdf.js (visualizador dos PDFs na assinatura digital), direto do pacote
app.use('/libs/pdfjs', express.static(path.join(__dirname, 'node_modules', 'pdfjs-dist', 'build'), {
  maxAge: CACHE_LONGO,
  index: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.mjs')) res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
  },
}));

app.use((req, res, next) => {
  // Caminho privado pula o estático e segue para as rotas (que exigem login);
  // sem rota correspondente, termina em 404.
  if (caminhoPrivadoEmPublic(req)) return next();
  return servirPublic(req, res, next);
});

// Rotas públicas
app.use('/auth', authRoutes);
// Assinatura digital: portal do externo, link em aberto e verificação (públicos)
app.use(assinaturaPublicaRoutes);

// Rotas protegidas (com autenticação e carregamento de unidades)
app.use('/api', authenticateToken, loadUnidades, apiRoutes);
app.use('/inicio', authenticateToken, loadUnidades, dashboardRoutes);
app.use('/processos', authenticateToken, loadUnidades, processoRoutes);
app.use('/documentos', authenticateToken, loadUnidades, documentoRoutes);
app.use('/fornecedores', authenticateToken, loadUnidades, fornecedorRoutes);
app.use('/documentos-pdf', authenticateToken, loadUnidades, documentoPDFRoutes);
app.use('/fluxos', authenticateToken, loadUnidades, fluxoRoutes);
app.use('/upload', authenticateToken, uploadRoutes);
app.use('/protocolo', authenticateToken, loadUnidades, protocoloRoutes);
app.use('/tramitacao', authenticateToken, loadUnidades, tramitacaoRoutes);
app.use('/grupos', authenticateToken, loadUnidades, grupoRoutes);
app.use('/unidades', authenticateToken, loadUnidades, unidadeRoutes);
app.use('/cadastros/usuarios', authenticateToken, loadUnidades, usuarioRoutes);
app.use('/contratos', authenticateToken, loadUnidades, contratoRoutes);
app.use('/assinaturas-doc', authenticateToken, loadUnidades, assinaturaDocRoutes);
app.use('/assinatura-digital', authenticateToken, loadUnidades, assinaturaDigitalRoutes);
app.use('/centros-custo',  authenticateToken, loadUnidades, centroCustoRoutes);
app.use('/notificacoes', authenticateToken, loadUnidades, notificacaoRoutes);
app.use('/patrimonio', authenticateToken, loadUnidades, patrimonioRoutes);
app.get('/api/notificacoes/nao-lidas', authenticateToken, NotificacaoController.contarNaoLidas);

// Rota raiz
app.get('/', (req, res) => {
  res.redirect('/auth/login');
});

// Rota de health check
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    timestamp: new Date().toISOString(),
    env: process.env.NODE_ENV || 'development'
  });
});

// Rota de diagnóstico do CSS — só fora de produção: expõe caminhos absolutos
// do servidor, informação útil para quem estiver sondando a aplicação.
if (process.env.NODE_ENV !== 'production') {
  app.get('/test-css', (req, res) => {
    const fs = require('fs');
    const cssPath = path.join(__dirname, 'public', 'css', 'output.css');
    const exists = fs.existsSync(cssPath);
    const stats = exists ? fs.statSync(cssPath) : null;

    res.json({
      cssExists: exists,
      cssPath: cssPath,
      cssSize: stats ? stats.size : 0,
      publicPath: path.join(__dirname, 'public')
    });
  });
}

// Socket.io
socketHandler(io);

// ── Verificador de aniversários ────────────────────────────────────────────
// Com múltiplas réplicas, cada instância dispararia as mesmas notificações;
// ENABLE_SCHEDULER=false desliga o agendador nas réplicas extras.
// A primeira execução espera o servidor subir para não competir com o boot.
if (process.env.ENABLE_SCHEDULER !== 'false') {
  const UM_DIA = 24 * 60 * 60 * 1000;
  const rodar = () => {
    NotificacaoController.verificarAniversarios()
      .catch(err => console.error('❌ Erro ao verificar aniversários:', err.message));
  };
  setTimeout(rodar, 30 * 1000).unref();
  setInterval(rodar, UM_DIA).unref();

  // Tarefas de fluxo vencidas: avisa o grupo responsável uma única vez por
  // tarefa (processo_etapas.notificada_atraso_em). A marcação usa SKIP LOCKED,
  // então mesmo duas instâncias com o agendador ligado não duplicam o aviso.
  const UMA_HORA = 60 * 60 * 1000;
  const verificarAtrasos = () => {
    require('./services/FluxoEngine').notificarTarefasAtrasadas()
      .then(n => { if (n > 0) console.log(`⏰ ${n} tarefa(s) atrasada(s) notificada(s)`); })
      .catch(err => console.error('❌ Erro ao verificar tarefas atrasadas:', err.message));
  };
  setTimeout(verificarAtrasos, 60 * 1000).unref();
  setInterval(verificarAtrasos, UMA_HORA).unref();

  // Patrimônio: garantias que vencem em 30 dias (um aviso por bem)
  const avisarGarantias = () => {
    require('./services/patrimonio/avisos').avisarGarantias()
      .then(n => { if (n > 0) console.log(`🛡️ ${n} garantia(s) vencendo avisada(s)`); })
      .catch(err => console.error('❌ Erro ao avisar garantias do patrimônio:', err.message));
  };
  setTimeout(avisarGarantias, 90 * 1000).unref();
  setInterval(avisarGarantias, UM_DIA).unref();
}

// Assinatura digital: converte, em segundo plano, os documentos do módulo
// anterior que ainda não foram convertidos (idempotente; roda a cada início).
if (process.env.ASSINATURA_CONVERTER_LEGADO !== 'false' && process.env.NODE_ENV !== 'test') {
  setTimeout(() => {
    require('./services/assinatura/legado').converterTudo()
      .catch(err => console.error('❌ Assinatura digital: conversão dos documentos antigos falhou:', err.message))
      // Termos do patrimônio gravados cujo documento não chegou a ser gerado
      .then(() => require('./services/patrimonio/termos').gerarPendentes())
      .then(n => { if (n) console.log(`✍️  Patrimônio: ${n} termo(s) enviado(s) para assinatura`); })
      .catch(err => console.error('❌ Patrimônio: geração dos termos pendentes falhou:', err.message));
  }, 20 * 1000).unref();
}

// 404: nenhuma rota atendeu. Pedidos de API/JSON recebem JSON; o resto, a
// página de erro (avulsa quando não há usuário autenticado nesta requisição).
app.use((req, res) => {
  const querJson = req.originalUrl.startsWith('/api/') || req.xhr
    || (req.headers.accept || '').includes('application/json');
  if (querJson) {
    return res.status(404).json({ success: false, message: 'Recurso não encontrado' });
  }
  res.status(404).render('error', {
    status: 404,
    title: 'Página não encontrada - Nexus',
    message: 'O endereço acessado não existe ou foi removido.',
    ...(req.user ? { user: req.user } : {})
  });
});

// Error handler (deve ser o último middleware)
app.use(errorHandler);

// Iniciar servidor
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🚀 Servidor rodando na porta ${PORT}`);
  console.log(`📊 Ambiente: ${process.env.NODE_ENV || 'development'}`);
  console.log(`📝 Editor Visual de Documentos: Ativo`);
});

module.exports = { app, io };
