-- Migration 035: Patrimônio — fases 2 e 3
--
-- Fase 2: movimentações (transferência com trânsito e recebimento, mudança de
-- setor/responsável, manutenção, cessão e baixa com aprovação) e termos
-- assinados pelo módulo Assinaturas.
-- Fase 3: inventário por QR code, fechamento mensal da depreciação e log das
-- ações do módulo que não pertencem a um bem só.
--
-- Também permite que o módulo Assinaturas peça a assinatura de uma pessoa
-- específica (antes só aceitava grupos): os termos do patrimônio são
-- assinados pelo responsável, pela comissão do inventário, etc.

-- ── Assinaturas: assinante designado (pessoa) ──────────────────────────────
ALTER TABLE assinaturas_documentos ADD COLUMN IF NOT EXISTS usuario_designado_id INTEGER REFERENCES usuarios(id);
CREATE INDEX IF NOT EXISTS idx_assin_doc_designado ON assinaturas_documentos (usuario_designado_id) WHERE status = 'pendente';

-- Documento gerado por outro módulo (ex.: 'patrimonio_termo') — permite voltar à origem
ALTER TABLE documentos_gerados ADD COLUMN IF NOT EXISTS origem VARCHAR(40);
ALTER TABLE documentos_gerados ADD COLUMN IF NOT EXISTS origem_id INTEGER;

-- ── Bens: dados da baixa e controle de aviso de garantia ───────────────────
ALTER TABLE patrimonio_bens ADD COLUMN IF NOT EXISTS baixado_em DATE;
ALTER TABLE patrimonio_bens ADD COLUMN IF NOT EXISTS garantia_avisada_em DATE;

-- ── Movimentações ──────────────────────────────────────────────────────────
-- tipo:   transferencia (entre unidades, com trânsito e recebimento)
--         mudanca_interna (setor/responsável/centro de custo na mesma unidade)
--         manutencao, cessao (saída temporária com retorno)
--         baixa (com aprovação da Diretoria)
-- status: solicitada → [aguardando_patrimonio] → em_transito → concluida | recusada
--         solicitada → concluida (mudança interna)          | reprovada | cancelada
--         em_andamento → concluida (manutenção/cessão: retorno)
--         solicitada → concluida (baixa aprovada)           | reprovada | cancelada
CREATE SEQUENCE IF NOT EXISTS patrimonio_movimentacao_seq START 1;

CREATE TABLE IF NOT EXISTS patrimonio_movimentacoes (
  id                    SERIAL PRIMARY KEY,
  numero                VARCHAR(20) NOT NULL UNIQUE,
  tipo                  VARCHAR(20) NOT NULL,
  status                VARCHAR(25) NOT NULL,
  motivo                TEXT NOT NULL,

  unidade_origem_id     INTEGER NOT NULL REFERENCES unidades(id),
  unidade_destino_id    INTEGER REFERENCES unidades(id),
  setor_destino_id      INTEGER REFERENCES patrimonio_setores(id),
  responsavel_destino_id INTEGER REFERENCES usuarios(id),
  centro_custo_destino_id INTEGER REFERENCES centros_custo(id),

  -- Bem de parceria: o setor de Patrimônio confere se o destino é compatível
  exige_aceite_patrimonio BOOLEAN NOT NULL DEFAULT false,
  aceite_patrimonio_por INTEGER REFERENCES usuarios(id),
  aceite_patrimonio_em  TIMESTAMP,
  aceite_patrimonio_obs TEXT,

  -- Manutenção / cessão
  fornecedor_id         INTEGER REFERENCES fornecedores(id),
  terceiro              VARCHAR(255),
  contrato_id           INTEGER REFERENCES contratos(id),
  data_saida            DATE,
  previsao_retorno      DATE,
  custo                 NUMERIC(15,2),
  data_retorno          DATE,
  retorno_obs           TEXT,

  -- Baixa
  motivo_baixa          VARCHAR(30),
  valor_baixa           NUMERIC(15,2),
  data_baixa            DATE,

  solicitado_por        INTEGER NOT NULL REFERENCES usuarios(id),
  solicitado_em         TIMESTAMP NOT NULL DEFAULT NOW(),
  aprovado_por          INTEGER REFERENCES usuarios(id),
  aprovado_em           TIMESTAMP,
  aprovacao_obs         TEXT,
  reprovado_por         INTEGER REFERENCES usuarios(id),
  reprovado_em          TIMESTAMP,
  reprovacao_motivo     TEXT,
  recebido_por          INTEGER REFERENCES usuarios(id),
  recebido_em           TIMESTAMP,
  recusa_motivo         TEXT,
  cancelado_por         INTEGER REFERENCES usuarios(id),
  cancelado_em          TIMESTAMP,
  concluido_em          TIMESTAMP,
  inventario_id         INTEGER,
  atualizado_em         TIMESTAMP NOT NULL DEFAULT NOW(),

  CONSTRAINT patrimonio_mov_tipo CHECK (tipo IN ('transferencia', 'mudanca_interna', 'manutencao', 'cessao', 'baixa')),
  CONSTRAINT patrimonio_mov_status CHECK (status IN ('solicitada', 'aguardando_patrimonio', 'em_transito', 'em_andamento', 'concluida', 'recusada', 'reprovada', 'cancelada')),
  CONSTRAINT patrimonio_mov_motivo_baixa CHECK (motivo_baixa IS NULL OR motivo_baixa IN ('doacao', 'venda', 'descarte', 'furto_roubo', 'extravio', 'sinistro', 'devolucao_concedente')),
  CONSTRAINT patrimonio_mov_custo CHECK (custo IS NULL OR custo >= 0),
  CONSTRAINT patrimonio_mov_valor_baixa CHECK (valor_baixa IS NULL OR valor_baixa >= 0)
);
CREATE INDEX IF NOT EXISTS idx_patrimonio_mov_status ON patrimonio_movimentacoes (status, tipo);
CREATE INDEX IF NOT EXISTS idx_patrimonio_mov_origem ON patrimonio_movimentacoes (unidade_origem_id, status);
CREATE INDEX IF NOT EXISTS idx_patrimonio_mov_destino ON patrimonio_movimentacoes (unidade_destino_id, status);

-- Bens da movimentação, com a posição de antes (para devolver na recusa e
-- para o histórico)
CREATE TABLE IF NOT EXISTS patrimonio_movimentacao_itens (
  id                    SERIAL PRIMARY KEY,
  movimentacao_id       INTEGER NOT NULL REFERENCES patrimonio_movimentacoes(id),
  bem_id                INTEGER NOT NULL REFERENCES patrimonio_bens(id),
  unidade_origem_id     INTEGER NOT NULL REFERENCES unidades(id),
  setor_origem_id       INTEGER NOT NULL REFERENCES patrimonio_setores(id),
  responsavel_origem_id INTEGER NOT NULL REFERENCES usuarios(id),
  centro_custo_origem_id INTEGER NOT NULL REFERENCES centros_custo(id),
  situacao_anterior     VARCHAR(20) NOT NULL,
  estado_retorno        VARCHAR(20),
  UNIQUE (movimentacao_id, bem_id)
);
CREATE INDEX IF NOT EXISTS idx_patrimonio_mov_itens_bem ON patrimonio_movimentacao_itens (bem_id);

-- Um bem só pode estar em uma movimentação aberta por vez
CREATE OR REPLACE FUNCTION patrimonio_mov_um_aberto() RETURNS trigger AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM patrimonio_movimentacao_itens i
      JOIN patrimonio_movimentacoes m ON m.id = i.movimentacao_id
     WHERE i.bem_id = NEW.bem_id AND i.movimentacao_id <> NEW.movimentacao_id
       AND m.status IN ('solicitada', 'aguardando_patrimonio', 'em_transito', 'em_andamento')
  ) THEN
    RAISE EXCEPTION 'O bem já está em outra movimentação em andamento';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_patrimonio_mov_um_aberto ON patrimonio_movimentacao_itens;
CREATE TRIGGER trg_patrimonio_mov_um_aberto
  BEFORE INSERT ON patrimonio_movimentacao_itens
  FOR EACH ROW EXECUTE FUNCTION patrimonio_mov_um_aberto();

CREATE TABLE IF NOT EXISTS patrimonio_movimentacao_arquivos (
  id                SERIAL PRIMARY KEY,
  movimentacao_id   INTEGER NOT NULL REFERENCES patrimonio_movimentacoes(id),
  tipo              VARCHAR(30) NOT NULL,
  nome_original     VARCHAR(255) NOT NULL,
  caminho           VARCHAR(500) NOT NULL,
  tamanho           INTEGER,
  criado_por        INTEGER REFERENCES usuarios(id),
  criado_em         TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT patrimonio_mov_arq_tipo CHECK (tipo IN ('laudo', 'boletim_ocorrencia', 'termo_doacao', 'nf_venda', 'autorizacao_concedente', 'orcamento', 'nota_servico', 'outro'))
);
CREATE INDEX IF NOT EXISTS idx_patrimonio_mov_arq ON patrimonio_movimentacao_arquivos (movimentacao_id);
CREATE INDEX IF NOT EXISTS idx_patrimonio_mov_arq_caminho ON patrimonio_movimentacao_arquivos (caminho);

-- ── Termos (transferência, responsabilidade, baixa, inventário) ────────────
CREATE SEQUENCE IF NOT EXISTS patrimonio_termo_seq START 1;

CREATE TABLE IF NOT EXISTS patrimonio_termos (
  id                  SERIAL PRIMARY KEY,
  numero              VARCHAR(20) NOT NULL UNIQUE,
  tipo                VARCHAR(20) NOT NULL,
  unidade_id          INTEGER NOT NULL REFERENCES unidades(id),
  responsavel_id      INTEGER REFERENCES usuarios(id),
  movimentacao_id     INTEGER REFERENCES patrimonio_movimentacoes(id),
  inventario_id       INTEGER,
  documento_gerado_id INTEGER REFERENCES documentos_gerados(id),
  criado_por          INTEGER REFERENCES usuarios(id),
  criado_em           TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT patrimonio_termo_tipo CHECK (tipo IN ('transferencia', 'responsabilidade', 'baixa', 'inventario'))
);
CREATE INDEX IF NOT EXISTS idx_patrimonio_termos_resp ON patrimonio_termos (responsavel_id);
CREATE INDEX IF NOT EXISTS idx_patrimonio_termos_mov ON patrimonio_termos (movimentacao_id);

CREATE TABLE IF NOT EXISTS patrimonio_termo_itens (
  termo_id  INTEGER NOT NULL REFERENCES patrimonio_termos(id),
  bem_id    INTEGER NOT NULL REFERENCES patrimonio_bens(id),
  PRIMARY KEY (termo_id, bem_id)
);
CREATE INDEX IF NOT EXISTS idx_patrimonio_termo_itens_bem ON patrimonio_termo_itens (bem_id);

-- ── Inventário ─────────────────────────────────────────────────────────────
CREATE SEQUENCE IF NOT EXISTS patrimonio_inventario_seq START 1;

CREATE TABLE IF NOT EXISTS patrimonio_inventarios (
  id                SERIAL PRIMARY KEY,
  numero            VARCHAR(20) NOT NULL UNIQUE,
  unidade_id        INTEGER NOT NULL REFERENCES unidades(id),
  data_referencia   DATE NOT NULL,
  status            VARCHAR(15) NOT NULL DEFAULT 'aberto',
  gestor_id         INTEGER NOT NULL REFERENCES usuarios(id),
  observacoes       TEXT,
  aberto_por        INTEGER NOT NULL REFERENCES usuarios(id),
  aberto_em         TIMESTAMP NOT NULL DEFAULT NOW(),
  encerrado_por     INTEGER REFERENCES usuarios(id),
  encerrado_em      TIMESTAMP,
  cancelado_por     INTEGER REFERENCES usuarios(id),
  cancelado_em      TIMESTAMP,
  cancelamento_motivo TEXT,
  resumo            JSONB,
  CONSTRAINT patrimonio_inv_status CHECK (status IN ('aberto', 'encerrado', 'cancelado'))
);
-- Um inventário aberto por unidade
CREATE UNIQUE INDEX IF NOT EXISTS idx_patrimonio_inv_aberto ON patrimonio_inventarios (unidade_id) WHERE status = 'aberto';

CREATE TABLE IF NOT EXISTS patrimonio_inventario_comissao (
  inventario_id INTEGER NOT NULL REFERENCES patrimonio_inventarios(id),
  usuario_id    INTEGER NOT NULL REFERENCES usuarios(id),
  PRIMARY KEY (inventario_id, usuario_id)
);

-- Fotografia dos bens da unidade na abertura e o que a comissão encontrou
CREATE TABLE IF NOT EXISTS patrimonio_inventario_itens (
  id                    SERIAL PRIMARY KEY,
  inventario_id         INTEGER NOT NULL REFERENCES patrimonio_inventarios(id),
  bem_id                INTEGER NOT NULL REFERENCES patrimonio_bens(id),
  setor_esperado_id     INTEGER NOT NULL REFERENCES patrimonio_setores(id),
  responsavel_esperado_id INTEGER NOT NULL REFERENCES usuarios(id),
  situacao_esperada     VARCHAR(20) NOT NULL,
  estado_esperado       VARCHAR(20) NOT NULL,
  conferido_em          TIMESTAMP,
  conferido_por         INTEGER REFERENCES usuarios(id),
  modo                  VARCHAR(10),
  setor_encontrado_id   INTEGER REFERENCES patrimonio_setores(id),
  estado_encontrado     VARCHAR(20),
  foto_caminho          VARCHAR(500),
  observacao            TEXT,
  UNIQUE (inventario_id, bem_id),
  CONSTRAINT patrimonio_inv_item_modo CHECK (modo IS NULL OR modo IN ('qr', 'digitado'))
);

-- Achados: bem sem registro no sistema, ou bem de outra unidade encontrado aqui
CREATE TABLE IF NOT EXISTS patrimonio_inventario_achados (
  id              SERIAL PRIMARY KEY,
  inventario_id   INTEGER NOT NULL REFERENCES patrimonio_inventarios(id),
  tipo            VARCHAR(20) NOT NULL,
  bem_id          INTEGER REFERENCES patrimonio_bens(id),
  descricao       VARCHAR(255) NOT NULL,
  setor_id        INTEGER REFERENCES patrimonio_setores(id),
  foto_caminho    VARCHAR(500),
  observacao      TEXT,
  registrado_por  INTEGER NOT NULL REFERENCES usuarios(id),
  registrado_em   TIMESTAMP NOT NULL DEFAULT NOW(),
  bem_cadastrado_id INTEGER REFERENCES patrimonio_bens(id),
  CONSTRAINT patrimonio_inv_achado_tipo CHECK (tipo IN ('sem_registro', 'outra_unidade'))
);

-- ── Depreciação: fechamento mensal (competência congelada) ─────────────────
CREATE TABLE IF NOT EXISTS patrimonio_depreciacao_fechamentos (
  competencia   DATE PRIMARY KEY,
  total         NUMERIC(15,2) NOT NULL,
  bens          INTEGER NOT NULL,
  fechado_por   INTEGER NOT NULL REFERENCES usuarios(id),
  fechado_em    TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT patrimonio_comp_dia1 CHECK (EXTRACT(DAY FROM competencia) = 1)
);

CREATE TABLE IF NOT EXISTS patrimonio_depreciacao_mensal (
  competencia       DATE NOT NULL REFERENCES patrimonio_depreciacao_fechamentos(competencia) ON DELETE CASCADE,
  bem_id            INTEGER NOT NULL REFERENCES patrimonio_bens(id),
  unidade_id        INTEGER NOT NULL REFERENCES unidades(id),
  categoria_id      INTEGER NOT NULL REFERENCES patrimonio_categorias(id),
  conta_contabil_id INTEGER REFERENCES contas_contabeis(id),
  centro_custo_id   INTEGER NOT NULL REFERENCES centros_custo(id),
  origem_recurso    VARCHAR(30) NOT NULL,
  valor_aquisicao   NUMERIC(15,2) NOT NULL,
  valor_mes         NUMERIC(15,2) NOT NULL,
  acumulada         NUMERIC(15,2) NOT NULL,
  liquido           NUMERIC(15,2) NOT NULL,
  PRIMARY KEY (competencia, bem_id)
);

-- ── Log das ações do módulo (configuração, inventário, fechamentos…) ───────
CREATE TABLE IF NOT EXISTS patrimonio_log (
  id          BIGSERIAL PRIMARY KEY,
  acao        VARCHAR(60) NOT NULL,
  descricao   TEXT,
  dados       JSONB,
  usuario_id  INTEGER REFERENCES usuarios(id),
  ip          VARCHAR(64),
  criado_em   TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_patrimonio_log_data ON patrimonio_log (criado_em);

DROP TRIGGER IF EXISTS trg_patrimonio_log_imutavel ON patrimonio_log;
CREATE TRIGGER trg_patrimonio_log_imutavel
  BEFORE UPDATE OR DELETE ON patrimonio_log
  FOR EACH ROW EXECUTE FUNCTION patrimonio_historico_imutavel();
