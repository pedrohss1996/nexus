-- ============================================================================
-- Migration 030: emendas com controles próprios
-- ============================================================================
-- Cada emenda parlamentar passa a ter, como o estabelecimento, centros de
-- custo, metas, obrigações, anexos e aditivos. Os itens continuam ligados à
-- unidade (unidade_id) — o acesso é o do estabelecimento — e ganham
-- emenda_id: NULL = item do próprio estabelecimento; preenchido = da emenda.
--
-- A emenda ganha valor, ano, vigência e situação.
-- ============================================================================

ALTER TABLE emendas_parlamentares
  ADD COLUMN IF NOT EXISTS valor         NUMERIC(15,2),
  ADD COLUMN IF NOT EXISTS ano           INTEGER,
  ADD COLUMN IF NOT EXISTS vigencia_inicio DATE,
  ADD COLUMN IF NOT EXISTS vigencia_fim  DATE,
  ADD COLUMN IF NOT EXISTS situacao      VARCHAR(20) NOT NULL DEFAULT 'indicada';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'emenda_situacao_valida') THEN
    ALTER TABLE emendas_parlamentares ADD CONSTRAINT emenda_situacao_valida
      CHECK (situacao IN ('indicada','empenhada','paga','em_execucao','executada','cancelada'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'emenda_valor_nao_negativo') THEN
    ALTER TABLE emendas_parlamentares ADD CONSTRAINT emenda_valor_nao_negativo CHECK (valor IS NULL OR valor >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'emenda_ano_valido') THEN
    ALTER TABLE emendas_parlamentares ADD CONSTRAINT emenda_ano_valido CHECK (ano IS NULL OR ano BETWEEN 1990 AND 2100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'emenda_vigencia_ordem') THEN
    ALTER TABLE emendas_parlamentares ADD CONSTRAINT emenda_vigencia_ordem
      CHECK (vigencia_inicio IS NULL OR vigencia_fim IS NULL OR vigencia_fim >= vigencia_inicio);
  END IF;
END $$;

-- Itens que podem pertencer a uma emenda
ALTER TABLE centros_custo      ADD COLUMN IF NOT EXISTS emenda_id INTEGER REFERENCES emendas_parlamentares(id);
ALTER TABLE unidade_metas      ADD COLUMN IF NOT EXISTS emenda_id INTEGER REFERENCES emendas_parlamentares(id);
ALTER TABLE unidade_obrigacoes ADD COLUMN IF NOT EXISTS emenda_id INTEGER REFERENCES emendas_parlamentares(id);
ALTER TABLE unidade_anexos     ADD COLUMN IF NOT EXISTS emenda_id INTEGER REFERENCES emendas_parlamentares(id);
ALTER TABLE unidade_aditivos   ADD COLUMN IF NOT EXISTS emenda_id INTEGER REFERENCES emendas_parlamentares(id);

CREATE INDEX IF NOT EXISTS idx_centros_custo_emenda      ON centros_custo (emenda_id)      WHERE emenda_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_unidade_metas_emenda      ON unidade_metas (emenda_id)      WHERE emenda_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_unidade_obrigacoes_emenda ON unidade_obrigacoes (emenda_id) WHERE emenda_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_unidade_anexos_emenda     ON unidade_anexos (emenda_id)     WHERE emenda_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_unidade_aditivos_emenda   ON unidade_aditivos (emenda_id)   WHERE emenda_id IS NOT NULL;

-- Histórico da emenda: eventos da unidade marcados com a emenda
ALTER TABLE unidade_historico ADD COLUMN IF NOT EXISTS emenda_id INTEGER REFERENCES emendas_parlamentares(id);
CREATE INDEX IF NOT EXISTS idx_unidade_historico_emenda ON unidade_historico (emenda_id) WHERE emenda_id IS NOT NULL;
UPDATE unidade_historico
   SET emenda_id = (dados_extras->>'emenda_id')::int
 WHERE emenda_id IS NULL AND tipo_evento = 'emenda'
   AND dados_extras ? 'emenda_id'
   AND (dados_extras->>'emenda_id') ~ '^[0-9]+$'
   AND EXISTS (SELECT 1 FROM emendas_parlamentares e WHERE e.id = (dados_extras->>'emenda_id')::int);
