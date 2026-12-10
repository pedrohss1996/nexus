-- Migration 034: módulo Gestão › Patrimônio (fase 1 — cadastro)
--
-- Bens móveis do Instituto: cada bem tem uma plaqueta gerada pelo sistema
-- (única, nunca alterada nem reutilizada), fica numa unidade/setor sob a guarda
-- de um responsável e guarda o histórico completo, que não pode ser apagado.
--
-- Não existe exclusão de bem: cadastro feito por erro é "cancelado" com
-- justificativa (situacao = 'cancelado') e continua consultável.

-- ── Configuração geral (chave/valor) ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS patrimonio_config (
  chave         VARCHAR(60) PRIMARY KEY,
  valor         TEXT,
  atualizado_em TIMESTAMP NOT NULL DEFAULT NOW(),
  atualizado_por INTEGER REFERENCES usuarios(id)
);

INSERT INTO patrimonio_config (chave, valor) VALUES ('plaqueta_prefixo', 'SNG')
ON CONFLICT (chave) DO NOTHING;

-- Sequência única para todo o Instituto: a unidade fica no cadastro, não no
-- número, para a plaqueta não mudar numa transferência. Sequência não volta
-- atrás nem em rollback, então números nunca são reaproveitados.
CREATE SEQUENCE IF NOT EXISTS patrimonio_plaqueta_seq START 1;

-- ── Papéis do módulo (configurados por grupo) ──────────────────────────────
-- patrimonio   = setor de Patrimônio da sede (cadastra, edita, configura)
-- contabilidade = Financeiro / Contabilidade (consulta tudo, edita só dados contábeis)
-- diretoria    = Diretoria Estatutária (consulta tudo)
-- O gestor da unidade não precisa de papel: é quem tem perfil gestor ou é
-- líder de um grupo da unidade.
CREATE TABLE IF NOT EXISTS patrimonio_papeis (
  id        SERIAL PRIMARY KEY,
  papel     VARCHAR(20) NOT NULL,
  grupo_id  INTEGER NOT NULL REFERENCES grupos(id) ON DELETE CASCADE,
  criado_em TIMESTAMP NOT NULL DEFAULT NOW(),
  criado_por INTEGER REFERENCES usuarios(id),
  CONSTRAINT patrimonio_papel_valido CHECK (papel IN ('patrimonio', 'contabilidade', 'diretoria')),
  UNIQUE (papel, grupo_id)
);

-- ── Categorias (com vida útil, valor residual e conta contábil padrão) ─────
CREATE TABLE IF NOT EXISTS patrimonio_categorias (
  id                  SERIAL PRIMARY KEY,
  nome                VARCHAR(120) NOT NULL,
  vida_util_meses     INTEGER NOT NULL DEFAULT 120,
  valor_residual_pct  NUMERIC(5,2) NOT NULL DEFAULT 10,
  conta_contabil_codigo VARCHAR(50),
  ativo               BOOLEAN NOT NULL DEFAULT true,
  criado_em           TIMESTAMP NOT NULL DEFAULT NOW(),
  atualizado_em       TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT patrimonio_cat_vida CHECK (vida_util_meses > 0 AND vida_util_meses <= 1200),
  CONSTRAINT patrimonio_cat_residual CHECK (valor_residual_pct >= 0 AND valor_residual_pct < 100)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_patrimonio_cat_nome ON patrimonio_categorias (lower(btrim(nome)));

-- Padrões de partida (taxas usuais da RFB); a Contabilidade valida e ajusta
-- em Patrimônio › Configurações.
INSERT INTO patrimonio_categorias (nome, vida_util_meses, valor_residual_pct) VALUES
  ('Mobiliário', 120, 10),
  ('Informática', 60, 10),
  ('Equipamento médico-hospitalar', 120, 10),
  ('Eletrodoméstico', 120, 10),
  ('Veículo', 60, 20),
  ('Outros', 120, 10)
ON CONFLICT DO NOTHING;

-- ── Setores / salas por unidade ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS patrimonio_setores (
  id          SERIAL PRIMARY KEY,
  unidade_id  INTEGER NOT NULL REFERENCES unidades(id),
  nome        VARCHAR(120) NOT NULL,
  ativo       BOOLEAN NOT NULL DEFAULT true,
  criado_em   TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_patrimonio_setor_nome ON patrimonio_setores (unidade_id, lower(btrim(nome)));

-- ── Bens ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS patrimonio_bens (
  id                  SERIAL PRIMARY KEY,
  plaqueta            VARCHAR(30) NOT NULL UNIQUE,
  plaqueta_anterior   VARCHAR(60),

  -- Identificação
  descricao           VARCHAR(255) NOT NULL,
  categoria_id        INTEGER NOT NULL REFERENCES patrimonio_categorias(id),
  marca               VARCHAR(120),
  modelo              VARCHAR(120),
  numero_serie        VARCHAR(120),

  -- Localização
  unidade_id          INTEGER NOT NULL REFERENCES unidades(id),
  setor_id            INTEGER NOT NULL REFERENCES patrimonio_setores(id),
  responsavel_id      INTEGER NOT NULL REFERENCES usuarios(id),
  centro_custo_id     INTEGER NOT NULL REFERENCES centros_custo(id),

  -- Aquisição
  forma_entrada       VARCHAR(30) NOT NULL,
  fornecedor_id       INTEGER REFERENCES fornecedores(id),
  nf_numero           VARCHAR(60),
  nf_data             DATE,
  nf_chave            VARCHAR(44),
  data_aquisicao      DATE NOT NULL,
  valor_aquisicao     NUMERIC(15,2) NOT NULL,
  garantia_ate        DATE,
  contrato_id         INTEGER REFERENCES contratos(id),

  -- Origem do recurso
  origem_recurso      VARCHAR(30) NOT NULL DEFAULT 'proprio',
  instrumento         VARCHAR(120),
  orgao_concedente    VARCHAR(255),
  emenda_id           INTEGER REFERENCES emendas_parlamentares(id),
  inalienavel         BOOLEAN NOT NULL DEFAULT false,
  inalienavel_ate     DATE,

  -- Situação
  situacao            VARCHAR(20) NOT NULL DEFAULT 'ativo',
  estado_conservacao  VARCHAR(20) NOT NULL,

  -- Contábil
  conta_contabil_id   INTEGER REFERENCES contas_contabeis(id),
  vida_util_meses     INTEGER NOT NULL,
  valor_residual      NUMERIC(15,2) NOT NULL DEFAULT 0,

  -- Etiqueta
  etiqueta_impressa_em  TIMESTAMP,
  etiqueta_impressa_por INTEGER REFERENCES usuarios(id),

  -- Cancelamento (cadastro feito por erro)
  cancelado_em        TIMESTAMP,
  cancelado_por       INTEGER REFERENCES usuarios(id),
  motivo_cancelamento TEXT,

  importado           BOOLEAN NOT NULL DEFAULT false,
  criado_por          INTEGER REFERENCES usuarios(id),
  criado_em           TIMESTAMP NOT NULL DEFAULT NOW(),
  atualizado_em       TIMESTAMP NOT NULL DEFAULT NOW(),

  CONSTRAINT patrimonio_forma_valida CHECK (forma_entrada IN ('compra', 'doacao', 'cessao', 'transferencia_parceria')),
  CONSTRAINT patrimonio_origem_valida CHECK (origem_recurso IN ('proprio', 'termo_colaboracao', 'termo_fomento', 'contrato_gestao', 'convenio', 'emenda_parlamentar', 'doacao')),
  CONSTRAINT patrimonio_situacao_valida CHECK (situacao IN ('ativo', 'manutencao', 'cedido', 'transito', 'nao_localizado', 'baixado', 'cancelado')),
  CONSTRAINT patrimonio_estado_valido CHECK (estado_conservacao IN ('novo', 'bom', 'regular', 'ruim', 'inservivel')),
  CONSTRAINT patrimonio_valor_positivo CHECK (valor_aquisicao >= 0),
  CONSTRAINT patrimonio_residual_valido CHECK (valor_residual >= 0 AND valor_residual <= valor_aquisicao),
  CONSTRAINT patrimonio_vida_valida CHECK (vida_util_meses > 0 AND vida_util_meses <= 1200),
  -- Bem de parceria exige o instrumento informado
  CONSTRAINT patrimonio_parceria_instrumento CHECK (origem_recurso = 'proprio' OR coalesce(btrim(instrumento), '') <> '')
);

CREATE INDEX IF NOT EXISTS idx_patrimonio_bens_unidade     ON patrimonio_bens (unidade_id, situacao);
CREATE INDEX IF NOT EXISTS idx_patrimonio_bens_responsavel ON patrimonio_bens (responsavel_id);
CREATE INDEX IF NOT EXISTS idx_patrimonio_bens_categoria   ON patrimonio_bens (categoria_id);
CREATE INDEX IF NOT EXISTS idx_patrimonio_bens_setor       ON patrimonio_bens (setor_id);
CREATE INDEX IF NOT EXISTS idx_patrimonio_bens_nf_chave    ON patrimonio_bens (nf_chave) WHERE nf_chave IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_patrimonio_bens_garantia    ON patrimonio_bens (garantia_ate) WHERE garantia_ate IS NOT NULL;

-- ── Arquivos do bem (fotos, nota fiscal, documentos) ───────────────────────
CREATE TABLE IF NOT EXISTS patrimonio_arquivos (
  id            SERIAL PRIMARY KEY,
  bem_id        INTEGER NOT NULL REFERENCES patrimonio_bens(id),
  tipo          VARCHAR(20) NOT NULL,
  nome_original VARCHAR(255) NOT NULL,
  caminho       VARCHAR(500) NOT NULL,
  tamanho       INTEGER,
  ativo         BOOLEAN NOT NULL DEFAULT true,
  criado_por    INTEGER REFERENCES usuarios(id),
  criado_em     TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT patrimonio_arquivo_tipo CHECK (tipo IN ('foto', 'nota_fiscal', 'documento'))
);
CREATE INDEX IF NOT EXISTS idx_patrimonio_arquivos_bem ON patrimonio_arquivos (bem_id) WHERE ativo;
CREATE INDEX IF NOT EXISTS idx_patrimonio_arquivos_caminho ON patrimonio_arquivos (caminho);

-- ── Histórico / log (sem possibilidade de exclusão) ────────────────────────
CREATE TABLE IF NOT EXISTS patrimonio_historico (
  id          BIGSERIAL PRIMARY KEY,
  bem_id      INTEGER NOT NULL REFERENCES patrimonio_bens(id),
  evento      VARCHAR(40) NOT NULL,
  descricao   TEXT,
  antes       JSONB,
  depois      JSONB,
  usuario_id  INTEGER REFERENCES usuarios(id),
  ip          VARCHAR(64),
  criado_em   TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_patrimonio_historico_bem ON patrimonio_historico (bem_id, criado_em);

CREATE OR REPLACE FUNCTION patrimonio_historico_imutavel() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'O histórico do patrimônio não pode ser alterado nem excluído';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_patrimonio_historico_imutavel ON patrimonio_historico;
CREATE TRIGGER trg_patrimonio_historico_imutavel
  BEFORE UPDATE OR DELETE ON patrimonio_historico
  FOR EACH ROW EXECUTE FUNCTION patrimonio_historico_imutavel();

-- Bem também não se exclui (só cancela)
CREATE OR REPLACE FUNCTION patrimonio_bem_sem_exclusao() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Bem patrimonial não pode ser excluído; use o cancelamento com justificativa';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_patrimonio_bem_sem_exclusao ON patrimonio_bens;
CREATE TRIGGER trg_patrimonio_bem_sem_exclusao
  BEFORE DELETE ON patrimonio_bens
  FOR EACH ROW EXECUTE FUNCTION patrimonio_bem_sem_exclusao();

-- Plaqueta é imutável: acompanha o bem por toda a vida
CREATE OR REPLACE FUNCTION patrimonio_plaqueta_imutavel() RETURNS trigger AS $$
BEGIN
  IF NEW.plaqueta IS DISTINCT FROM OLD.plaqueta THEN
    RAISE EXCEPTION 'O número da plaqueta não pode ser alterado';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_patrimonio_plaqueta_imutavel ON patrimonio_bens;
CREATE TRIGGER trg_patrimonio_plaqueta_imutavel
  BEFORE UPDATE ON patrimonio_bens
  FOR EACH ROW EXECUTE FUNCTION patrimonio_plaqueta_imutavel();
