// Testes: isolamento entre unidades, revogação de sessão e CSRF
// Cobrem as regras que impedem um gestor/usuário de uma unidade de ler ou
// alterar dados de outra, a revogação de JWT por token_version e o aceite do
// token CSRF na query string só em multipart.
//
// O banco é substituído por um stub que responde conforme o SQL recebido.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'segredo-de-teste-com-mais-de-32-caracteres!!';

// ── Stub do banco ───────────────────────────────────────────────────────────
const consultas = [];
let responder = () => ({ rows: [] });
const dbPath = require.resolve('../config/database');
const clienteFake = { query: async (sql, params) => { consultas.push({ sql, params }); return responder(sql, params); } };
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: {
    query: clienteFake.query,
    pool: { query: clienteFake.query, connect: async () => clienteFake },
    transaction: async (fn) => fn(clienteFake)
  }
};

const { csrf } = require('../middlewares/csrf');
const { authenticateToken } = require('../middlewares/authMiddleware');
const GrupoController = require('../controllers/GrupoController');
const UsuarioController = require('../controllers/UsuarioController');
const Grupo = require('../models/Grupo');
const Unidade = require('../models/Unidade');
const Contrato = require('../models/Contrato');
const acesso = require('../services/acesso');

function resFake() {
  const res = {
    statusCode: 200, jsonBody: null, renderView: null, renderData: null, redirectedTo: null,
    cookiesLimpos: [], locals: {},
    status(c) { res.statusCode = c; return res; },
    json(b) { res.jsonBody = b; return res; },
    render(v, d) { res.renderView = v; res.renderData = d; return res; },
    redirect(u) { res.redirectedTo = u; return res; },
    clearCookie(n) { res.cookiesLimpos.push(n); return res; },
    cookie() { return res; }
  };
  return res;
}

beforeEach(() => { consultas.length = 0; responder = () => ({ rows: [] }); });

// ── CSRF ────────────────────────────────────────────────────────────────────
describe('CSRF: token na query string', () => {
  const TOKEN = 'a'.repeat(64);
  const rodar = (req) => {
    let passou = false;
    const res = resFake();
    csrf({ method: 'POST', headers: {}, get: () => undefined, cookies: { csrf_token: TOKEN }, body: {}, ...req }, res, () => { passou = true; });
    return { passou, res };
  };

  test('aceito em multipart/form-data (corpo ainda não parseado)', () => {
    const { passou } = rodar({ query: { _csrf: TOKEN }, is: (t) => t === 'multipart/form-data' });
    assert.strictEqual(passou, true);
  });

  test('recusado em form comum (urlencoded)', () => {
    const { passou, res } = rodar({ query: { _csrf: TOKEN }, is: () => false });
    assert.strictEqual(passou, false);
    assert.strictEqual(res.statusCode, 403);
  });

  test('corpo continua valendo', () => {
    const { passou } = rodar({ body: { _csrf: TOKEN }, query: {}, is: () => false });
    assert.strictEqual(passou, true);
  });
});

// ── Revogação de sessão ─────────────────────────────────────────────────────
describe('authenticateToken: token_version', () => {
  const usuario = { id: 5, nome: 'U', email: 'u@x', perfil: 'gestor', ativo: true, token_version: 3 };
  const reqCom = (versao) => ({
    path: '/grupos', originalUrl: '/grupos', headers: {},
    cookies: { token: jwt.sign({ userId: 5, perfil: 'gestor', token_version: versao }, process.env.JWT_SECRET) }
  });

  test('versão igual à do banco autentica (sem expor token_version)', async () => {
    responder = () => ({ rows: [usuario] });
    const req = reqCom(3);
    let passou = false;
    await authenticateToken(req, resFake(), () => { passou = true; });
    assert.strictEqual(passou, true);
    assert.strictEqual(req.user.id, 5);
    assert.strictEqual(req.user.token_version, undefined);
  });

  test('versão antiga (senha trocada/logout) é rejeitada e o cookie limpo', async () => {
    responder = () => ({ rows: [usuario] });
    const res = resFake();
    let passou = false;
    await authenticateToken(reqCom(2), res, () => { passou = true; });
    assert.strictEqual(passou, false);
    assert.strictEqual(res.redirectedTo, '/auth/login');
    assert.ok(res.cookiesLimpos.includes('token'));
  });

  test('token sem token_version vale como versão 0', async () => {
    responder = () => ({ rows: [{ ...usuario, token_version: 0 }] });
    const req = reqCom(undefined);
    let passou = false;
    await authenticateToken(req, resFake(), () => { passou = true; });
    assert.strictEqual(passou, true);
  });
});

// ── Grupos ──────────────────────────────────────────────────────────────────
describe('GrupoController: unidade do grupo', () => {
  // Grupo 10 pertence à unidade 2; o gestor só tem acesso à unidade 1
  const grupoB = { id: 10, nome: 'Equipe B', unidade_id: 2, unidade_nome: 'B' };
  const gestorA = { id: 7, email: 'g@a', perfil: 'gestor' };
  const banco = (sql) => {
    if (/FROM grupos g\s+INNER JOIN unidades u/.test(sql) && /WHERE g.id = \$1/.test(sql)) return { rows: [grupoB] };
    if (/FROM unidades u\s+WHERE u.id = \$2/.test(sql)) return { rows: [] }; // usuarioTemAcesso → não
    return { rows: [] };
  };

  test('gestor de outra unidade não remove membro (404) e nada é apagado', async () => {
    responder = banco;
    const res = resFake();
    await GrupoController.removerMembro({ params: { id: '10', usuario_id: '99' }, user: gestorA, headers: {}, query: {}, body: {} }, res);
    assert.strictEqual(res.statusCode, 404);
    assert.ok(!consultas.some(c => /DELETE FROM usuarios_grupos/.test(c.sql)));
  });

  test('gestor de outra unidade não define líder (404)', async () => {
    responder = banco;
    const res = resFake();
    await GrupoController.definirLider({ params: { id: '10', usuario_id: '99' }, user: gestorA, headers: {}, query: {}, body: { is_lider: true } }, res);
    assert.strictEqual(res.statusCode, 404);
    assert.ok(!consultas.some(c => /UPDATE usuarios_grupos/.test(c.sql)));
  });

  test('gestor de outra unidade não vê detalhes (404)', async () => {
    responder = banco;
    const res = resFake();
    await GrupoController.detalhes({ params: { id: '10' }, user: gestorA, headers: {}, query: {} }, res);
    assert.strictEqual(res.statusCode, 404);
    assert.ok(!consultas.some(c => /usuarios_grupos ug\s+ON u.id = ug.usuario_id/.test(c.sql) || /buscarMembros/.test(c.sql)));
  });

  test('admin não desativa o grupo "Geral"', async () => {
    responder = (sql) => (/WHERE g.id = \$1/.test(sql) ? { rows: [{ ...grupoB, nome: 'Geral' }] } : { rows: [] });
    const res = resFake();
    await GrupoController.desativar({ params: { id: '10' }, user: { id: 1, perfil: 'admin' }, headers: {}, query: {} }, res);
    assert.strictEqual(res.statusCode, 409);
    assert.ok(!consultas.some(c => /UPDATE grupos SET ativo = false/.test(c.sql)));
  });

  test('Grupo.atualizar não altera unidade_id', async () => {
    await Grupo.atualizar(10, { nome: 'x', descricao: 'y', unidade_id: 2 });
    const sql = consultas.find(c => /UPDATE grupos/.test(c.sql)).sql;
    assert.ok(!/unidade_id\s*=/.test(sql.split('WHERE')[0]));
  });

  test('Grupo.buscarTodos filtra pelas unidades permitidas (lista vazia = nada)', async () => {
    await Grupo.buscarTodos({ unidades_permitidas: [] });
    const c = consultas[0];
    assert.match(c.sql, /g\.unidade_id = ANY\(\$1::int\[\]\)/);
    assert.deepStrictEqual(c.params[0], []);
  });

  test('Grupo.desativar remove os vínculos dos membros', async () => {
    responder = (sql) => (/UPDATE grupos SET ativo = false/.test(sql) ? { rows: [{ id: 10 }] } : { rows: [{ usuario_id: 3 }] });
    const r = await Grupo.desativar(10);
    assert.ok(consultas.some(c => /DELETE FROM usuarios_grupos WHERE grupo_id/.test(c.sql)));
    assert.deepStrictEqual(r.membros_removidos, [3]);
  });
});

// ── Acesso só por grupo ativo ───────────────────────────────────────────────
describe('Unidade: acesso conta só grupos ativos', () => {
  test('buscarPorUsuario exige grupo ativo, inclusive na unidade administradora', async () => {
    await Unidade.buscarPorUsuario(5, 'gestor');
    const sql = consultas[0].sql;
    assert.match(sql, /JOIN grupos g ON g.id = ug.grupo_id AND g.ativo = true/);
    assert.match(sql, /JOIN grupos gt\s+ON gt.id = ugt.grupo_id AND gt.ativo = true/);
  });

  test('usuarioTemAcesso exige grupo ativo', async () => {
    await Unidade.usuarioTemAcesso(5, 'gestor', 2);
    assert.match(consultas[0].sql, /g.ativo = true/);
  });

  test('unidadesPermitidasDe: admin sem filtro, demais usam o middleware', async () => {
    assert.strictEqual(await acesso.unidadesPermitidasDe({ user: { id: 1, perfil: 'admin' } }), null);
    assert.deepStrictEqual(await acesso.unidadesPermitidasDe({ user: { id: 2, perfil: 'gestor' }, unidadesPermitidas: [1, '3'] }), [1, 3]);
  });
});

// ── Contratos: sub-recursos presos ao contrato da rota ──────────────────────
describe('Contrato: sub-recursos exigem contrato_id', () => {
  const casos = [
    ['excluirObrigacao', () => Contrato.excluirObrigacao(1, 2)],
    ['atualizarObrigacao', () => Contrato.atualizarObrigacao(1, 2, {})],
    ['excluirPagamento', () => Contrato.excluirPagamento(1, 2)],
    ['excluirSLA', () => Contrato.excluirSLA(1, 2)],
    ['buscarAnexo', () => Contrato.buscarAnexo(1, 2)],
    ['excluirAnexo', () => Contrato.excluirAnexo(1, 2)]
  ];
  for (const [nome, chamar] of casos) {
    test(`${nome} filtra por contrato_id`, async () => {
      responder = () => ({ rows: [], rowCount: 0 });
      await chamar();
      assert.match(consultas[0].sql, /contrato_id\s*=\s*\$\d/);
      assert.ok(consultas[0].params.includes(2));
    });
  }

  test('criar usa advisory lock por unidade e gera o código se vier vazio', async () => {
    responder = (sql) => {
      if (/MAX\(substring/.test(sql)) return { rows: [{ n: 7 }] };
      if (/INSERT INTO contratos/.test(sql)) return { rows: [{ id: 1 }] };
      return { rows: [] };
    };
    await Contrato.criar({ nome: 'x', tipo: 'fornecimento', unidade_id: 4, codigo: '' });
    assert.ok(consultas.some(c => /pg_advisory_xact_lock/.test(c.sql) && c.params[1] === 4));
    const ins = consultas.find(c => /INSERT INTO contratos/.test(c.sql));
    assert.strictEqual(ins.params[0], 'CTR-0007');
  });
});

// ── Usuários ────────────────────────────────────────────────────────────────
describe('UsuarioController', () => {
  test('criar recusa perfil fora da lista', async () => {
    const res = resFake();
    await UsuarioController.criar({
      user: { id: 1, perfil: 'admin' }, headers: {}, session: {},
      body: { nome: 'x', email: 'x@x', login: 'xxx', senha: 'abcdef', confirmar_senha: 'abcdef', perfil: 'root', grupo_id: '1' }
    }, res);
    assert.strictEqual(res.renderData.erro, 'Perfil inválido');
    assert.ok(!consultas.some(c => /INSERT INTO usuarios/.test(c.sql)));
  });

  test('trocar a própria senha sem a senha atual é recusado', async () => {
    responder = (sql) => (/FROM usuarios\s+WHERE id = \$1/.test(sql) ? { rows: [{ id: 5, nome: 'U' }] } : { rows: [] });
    const res = resFake();
    await UsuarioController.alterarSenha({
      params: { id: '5' }, user: { id: 5, perfil: 'usuario' }, headers: {},
      body: { nova_senha: 'novasenha', confirmar_senha: 'novasenha' }
    }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.ok(!consultas.some(c => /UPDATE usuarios\s+SET senha/.test(c.sql)));
  });
});
