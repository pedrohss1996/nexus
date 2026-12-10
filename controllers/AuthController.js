const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { query } = require('../config/database');
const { auditLog } = require('../utils/logger');
const { destinoSeguro } = require('../utils/destinoSeguro');
// Emite o JWT e grava o cookie de sessão. token_version precisa bater com
// usuarios.token_version (ver authenticateToken) — é assim que trocar a senha,
// desativar o usuário ou sair invalida os tokens já emitidos.
function emitirSessao(res, user) {
  const token = jwt.sign(
    {
      userId: user.id,
      email: user.email,
      perfil: user.perfil,
      token_version: parseInt(user.token_version, 10) || 0
    },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '24h' }
  );
  res.cookie('token', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax', // impede envio do cookie em requisições cross-site (CSRF)
    maxAge: 24 * 60 * 60 * 1000 // 24 horas
  });
  return token;
}

class AuthController {
  // Mostrar página de login
  // Para exibir uma imagem à esquerda: coloque o arquivo em public/imgs/login-banner.jpg
  // ou defina process.env.LOGIN_IMAGE_PATH com o caminho desejado
  static showLogin(req, res) {
    const loginImage = process.env.LOGIN_IMAGE_PATH || '/imgs/login-banner.jpg';
    res.render('auth/login', {
      title: 'Login - DataFlow',
      error: null,
      loginImage,
      voltar: destinoSeguro(req.query.voltar) || ''
    });
  }

  // Processar login
  static async login(req, res) {
    try {
      // Acesso pelo nome de usuário (login), sem diferenciar maiúsculas
      const login = String(req.body.usuario || '').trim();
      const senha = req.body.senha;

      // Buscar usuário
      const result = await query(
        'SELECT id, nome, email, login, senha, perfil, ativo, token_version FROM usuarios WHERE lower(login) = lower($1)',
        [login]
      );

      // Falhas respondem 401 (não 200): o loginLimiter usa
      // skipSuccessfulRequests, que trata qualquer status < 400 como sucesso —
      // com 200 nenhuma tentativa errada era contada e o brute-force ficava livre.
      const loginImage = process.env.LOGIN_IMAGE_PATH || '/imgs/login-banner.jpg';
      const voltar = destinoSeguro(req.body.voltar) || '';
      const falhar = (error) => res.status(401).render('auth/login', {
        title: 'Login - DataFlow',
        error,
        loginImage,
        voltar
      });

      if (result.rows.length === 0) {
        return falhar('Usuário ou senha inválidos');
      }

      const user = result.rows[0];

      // Senha antes do status "ativo": checar ativo primeiro revelava, sem
      // senha, quais e-mails existem no sistema.
      const senhaValida = await bcrypt.compare(senha || '', user.senha);
      if (!senhaValida) {
        auditLog('TENTATIVA_LOGIN_INVALIDA', null, { login, ip: req.ip });
        return falhar('Usuário ou senha inválidos');
      }

      if (!user.ativo) {
        return falhar('Usuário inativo. Entre em contato com o administrador.');
      }

      // Gerar token JWT e salvar em cookie
      emitirSessao(res, user);

      // Registrar login bem-sucedido
      auditLog('LOGIN_SUCESSO', user.id, { login: user.login, ip: req.ip });

      // Volta para a página pedida antes do login (ex.: ficha aberta pelo QR
      // code) ou vai para o início
      res.redirect(voltar || '/inicio');
    } catch (error) {
      console.error('Erro no login:', error);
      const loginImage = process.env.LOGIN_IMAGE_PATH || '/imgs/login-banner.jpg';
      res.render('auth/login', {
        title: 'Login - DataFlow',
        error: 'Erro ao processar login. Tente novamente.',
        loginImage,
        voltar: destinoSeguro(req.body && req.body.voltar) || ''
      });
    }
  }

  // Logout via GET (link antigo do cabeçalho): só apaga o cookie. Não revoga
  // o token no servidor porque GET pode ser disparado por qualquer página
  // (<img src="/auth/logout">) e não passa pela verificação de CSRF.
  static logout(req, res) {
    res.clearCookie('token');
    res.redirect('/auth/login');
  }

  // Logout via POST (com CSRF): além de apagar o cookie, incrementa
  // token_version — qualquer cópia do token (outro navegador, token vazado)
  // deixa de valer.
  static async logoutPost(req, res) {
    try {
      const token = req.cookies?.token;
      if (token && process.env.JWT_SECRET) {
        let decoded = null;
        try { decoded = jwt.verify(token, process.env.JWT_SECRET); } catch (_) { /* token inválido: nada a revogar */ }
        if (decoded && decoded.userId && !decoded.mock) {
          // Só revoga se o token ainda é o vigente (não deixa um token velho
          // derrubar a sessão nova de outra pessoa/aba).
          await query(
            `UPDATE usuarios SET token_version = token_version + 1
              WHERE id = $1 AND token_version = $2`,
            [decoded.userId, parseInt(decoded.token_version, 10) || 0]
          );
          auditLog('LOGOUT', decoded.userId, { ip: req.ip });
        }
      }
    } catch (error) {
      console.error('Erro ao revogar sessão no logout:', error);
    }
    res.clearCookie('token');
    res.redirect('/auth/login');
  }
}

AuthController.emitirSessao = emitirSessao;

module.exports = AuthController;
