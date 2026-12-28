-- Assinatura digital: PDF com campos posicionados (substitui documentos_gerados
-- + assinaturas_documentos e o fluxo gov.br de assinaturas_digitais).
--
-- Quem assina: usuários e grupos do próprio Nexus (usuarios / grupos /
-- usuarios_grupos, com CPF e cargo do cadastro do usuário), externos
-- cadastrados (link + CPF + senha) e externos "em aberto" (link + e-mail
-- verificado). Os documentos antigos são convertidos pelo próprio servidor ao
-- iniciar (services/assinatura/legado.js), preservando códigos e evidências.

-- ── Documento ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS assin_pdf (
  id                    SERIAL PRIMARY KEY,
  titulo                VARCHAR(300) NOT NULL,
  arquivo_original      VARCHAR(300) NOT NULL,  -- relativo a uploads/assinaturas
  arquivo_assinado      VARCHAR(300),           -- última versão gerada (carimbada e, com certificado, selada)
  paginas               INTEGER NOT NULL DEFAULT 1,
  status                VARCHAR(20) NOT NULL DEFAULT 'rascunho',
  unidade_id            INTEGER REFERENCES unidades(id),
  processo_id           INTEGER REFERENCES processos(id),
  origem                VARCHAR(40),            -- ex.: 'patrimonio_termo'
  origem_id             INTEGER,
  criado_por            INTEGER REFERENCES usuarios(id),
  criado_por_nome       VARCHAR(200) NOT NULL DEFAULT '',
  template_id           INTEGER REFERENCES templates_pdf(id) ON DELETE SET NULL,
  template_nome         VARCHAR(200),
  dados_variaveis       JSONB,
  observacao_inativacao TEXT,
  inativado_por         INTEGER REFERENCES usuarios(id),
  inativado_em          TIMESTAMP,
  hash_pdf              CHAR(64),               -- SHA-256 da versão atual
  legado_documento_id   INTEGER UNIQUE,         -- documentos_gerados.id convertido
  legado_token          VARCHAR(64) UNIQUE,     -- token_assinatura antigo (links velhos redirecionam)
  criado_em             TIMESTAMP NOT NULL DEFAULT NOW(),
  atualizado_em         TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT assin_pdf_status CHECK (status IN
    ('rascunho', 'pendente', 'finalizado', 'pronto_para_selar', 'inativado', 'cancelado'))
);
CREATE INDEX IF NOT EXISTS idx_assin_pdf_unidade  ON assin_pdf (unidade_id, criado_em DESC);
CREATE INDEX IF NOT EXISTS idx_assin_pdf_processo ON assin_pdf (processo_id) WHERE processo_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_assin_pdf_origem   ON assin_pdf (origem, origem_id) WHERE origem IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_assin_pdf_status   ON assin_pdf (status);

-- ── Pessoas de fora da instituição ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS assin_externo (
  id         SERIAL PRIMARY KEY,
  nome       VARCHAR(200) NOT NULL,
  cpf        CHAR(11) NOT NULL UNIQUE,
  email      VARCHAR(200),
  telefone   VARCHAR(30),
  cargo      VARCHAR(120),
  ativo      BOOLEAN NOT NULL DEFAULT TRUE,
  criado_por INTEGER REFERENCES usuarios(id),
  criado_em  TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_assin_externo_nome ON assin_externo (lower(nome)) WHERE ativo;

-- ── Campo de assinatura ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS assin_campo (
  id                   SERIAL PRIMARY KEY,
  pdf_id               INTEGER NOT NULL REFERENCES assin_pdf(id) ON DELETE CASCADE,
  pagina               INTEGER NOT NULL,                 -- 1-based
  norm_x               DOUBLE PRECISION NOT NULL,        -- 0..1, origem no canto superior esquerdo
  norm_y               DOUBLE PRECISION NOT NULL,
  norm_w               DOUBLE PRECISION NOT NULL,
  norm_h               DOUBLE PRECISION NOT NULL,
  tipo                 VARCHAR(10) NOT NULL,             -- usuario | grupo | externo | aberto
  usuario_id           INTEGER REFERENCES usuarios(id),
  grupo_id             INTEGER REFERENCES grupos(id) ON DELETE RESTRICT,
  externo_id           INTEGER REFERENCES assin_externo(id),
  rotulo               VARCHAR(200),                     -- nome de quem deve assinar, na criação
  token_aberto         VARCHAR(48) UNIQUE,               -- link do campo em aberto
  status               VARCHAR(10) NOT NULL DEFAULT 'pendente',
  observacao           TEXT,                             -- ressalva ou motivo do "não concordo"
  -- evidências
  assinado_por_id      INTEGER REFERENCES usuarios(id),
  assinado_por_nome    VARCHAR(200),
  assinado_por_cargo   VARCHAR(200),
  assinado_por_cpf     VARCHAR(11),
  ip                   VARCHAR(60),
  user_agent           VARCHAR(500),
  assinado_por_email   VARCHAR(200),
  email_verificado_em  TIMESTAMP,
  data_hora            TIMESTAMP,
  codigo_verificacao   VARCHAR(64) UNIQUE,               -- impresso no carimbo
  legado_assinatura_id INTEGER UNIQUE,                   -- assinaturas_documentos.id convertida
  criado_em            TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT assin_campo_tipo   CHECK (tipo IN ('usuario', 'grupo', 'externo', 'aberto')),
  CONSTRAINT assin_campo_status CHECK (status IN ('pendente', 'assinado', 'discordou')),
  CONSTRAINT assin_campo_dono   CHECK (
    (tipo = 'usuario' AND usuario_id IS NOT NULL) OR
    (tipo = 'grupo'   AND grupo_id   IS NOT NULL) OR
    (tipo = 'externo' AND externo_id IS NOT NULL) OR
    (tipo = 'aberto'  AND token_aberto IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_assin_campo_pdf     ON assin_campo (pdf_id);
CREATE INDEX IF NOT EXISTS idx_assin_campo_usuario ON assin_campo (usuario_id) WHERE status <> 'assinado';
CREATE INDEX IF NOT EXISTS idx_assin_campo_grupo   ON assin_campo (grupo_id)   WHERE status <> 'assinado';

-- ── Acesso de um externo a um documento (link + senha só em bcrypt) ────────
CREATE TABLE IF NOT EXISTS assin_externo_acesso (
  id         SERIAL PRIMARY KEY,
  pdf_id     INTEGER NOT NULL REFERENCES assin_pdf(id) ON DELETE CASCADE,
  externo_id INTEGER NOT NULL REFERENCES assin_externo(id),
  token      VARCHAR(64) NOT NULL UNIQUE,
  senha_hash VARCHAR(100),
  ativo      BOOLEAN NOT NULL DEFAULT TRUE,
  criado_em  TIMESTAMP NOT NULL DEFAULT NOW(),
  UNIQUE (pdf_id, externo_id)
);

-- ── Desafio de e-mail do externo "em aberto" ───────────────────────────────
CREATE TABLE IF NOT EXISTS assin_codigo_email (
  id          SERIAL PRIMARY KEY,
  campo_id    INTEGER NOT NULL REFERENCES assin_campo(id) ON DELETE CASCADE,
  nome        VARCHAR(200) NOT NULL,
  cpf         CHAR(11) NOT NULL,
  email       VARCHAR(200) NOT NULL,
  codigo_hash VARCHAR(100) NOT NULL,
  expira_em   TIMESTAMP NOT NULL,
  tentativas  INTEGER NOT NULL DEFAULT 0,
  usado_em    TIMESTAMP,
  ip          VARCHAR(60),
  user_agent  VARCHAR(500),
  criado_em   TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_assin_codigo_campo ON assin_codigo_email (campo_id);

-- ── Histórico de versões do PDF final (base da verificação por arquivo) ────
CREATE TABLE IF NOT EXISTS assin_hash_pdf (
  id        SERIAL PRIMARY KEY,
  pdf_id    INTEGER NOT NULL REFERENCES assin_pdf(id) ON DELETE CASCADE,
  versao    INTEGER NOT NULL,
  sha256    CHAR(64) NOT NULL,
  selado    BOOLEAN NOT NULL DEFAULT FALSE,
  motivo    VARCHAR(200),
  criado_em TIMESTAMP NOT NULL DEFAULT NOW(),
  UNIQUE (pdf_id, versao)
);
CREATE INDEX IF NOT EXISTS idx_assin_hash_sha ON assin_hash_pdf (sha256);

-- ── Certificado institucional (e-CNPJ A1) ──────────────────────────────────
CREATE TABLE IF NOT EXISTS assin_certificado (
  id                  SERIAL PRIMARY KEY,
  nome                VARCHAR(200) NOT NULL,
  sujeito             VARCHAR(300),
  emissor             VARCHAR(300),
  expira_em           TIMESTAMP,
  arquivo             VARCHAR(300) NOT NULL,   -- relativo a uploads/certs (fora de qualquer pasta pública)
  senha_criptografada TEXT NOT NULL,           -- AES-256-GCM
  ativo               BOOLEAN NOT NULL DEFAULT FALSE,
  enviado_por         INTEGER REFERENCES usuarios(id),
  criado_em           TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_assin_certificado_ativo ON assin_certificado (ativo) WHERE ativo;

-- ── Integrações ────────────────────────────────────────────────────────────
ALTER TABLE patrimonio_termos ADD COLUMN IF NOT EXISTS assin_pdf_id INTEGER REFERENCES assin_pdf(id);
CREATE INDEX IF NOT EXISTS idx_patrimonio_termos_assin ON patrimonio_termos (assin_pdf_id) WHERE assin_pdf_id IS NOT NULL;
-- HTML do termo até o documento ser gerado (a geração roda depois do COMMIT)
ALTER TABLE patrimonio_termos ADD COLUMN IF NOT EXISTS documento_html TEXT;
