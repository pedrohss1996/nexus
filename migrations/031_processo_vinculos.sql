-- ============================================================================
-- Migration 031: vínculos de processo com unidades e sub-unidades (emendas)
-- ============================================================================
-- O processo continua tendo uma unidade de origem (processos.unidade_id), onde
-- foi criado e onde o fluxo corre. Além dela, pode ser vinculado a N unidades
-- e/ou emendas parlamentares (sub-unidades). Cada linha é um vínculo:
--   emenda_id NULL        -> vínculo com a unidade
--   emenda_id preenchido  -> vínculo com a emenda (unidade_id = a da emenda)
-- As unidades vinculadas passam a ver o processo na lista delas.
-- ============================================================================

CREATE TABLE IF NOT EXISTS processo_vinculos (
  id          SERIAL PRIMARY KEY,
  processo_id INTEGER NOT NULL REFERENCES processos(id) ON DELETE CASCADE,
  unidade_id  INTEGER NOT NULL REFERENCES unidades(id),
  emenda_id   INTEGER REFERENCES emendas_parlamentares(id),
  criado_por  INTEGER REFERENCES usuarios(id),
  criado_em   TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS processo_vinculos_unico
  ON processo_vinculos (processo_id, unidade_id, COALESCE(emenda_id, 0));
CREATE INDEX IF NOT EXISTS processo_vinculos_unidade
  ON processo_vinculos (unidade_id);
CREATE INDEX IF NOT EXISTS processo_vinculos_emenda
  ON processo_vinculos (emenda_id) WHERE emenda_id IS NOT NULL;
