-- ============================================================================
-- Migration 029: emendas parlamentares vinculadas aos estabelecimentos
-- ============================================================================
-- Um estabelecimento (unidade) recebe N emendas parlamentares. Cada emenda
-- ganha um número de sequência único no sistema inteiro (exibido como
-- EMD-000001), independente do estabelecimento — é a referência interna.
--
-- O "número da emenda" é o número oficial dado pelo parlamento; não pode se
-- repetir para o mesmo tipo (municipal/estadual/federal) entre as emendas
-- ativas, para a mesma emenda não ser lançada em dois estabelecimentos.
--
-- Contratos podem indicar qual emenda é a fonte do recurso (opcional).
-- ============================================================================

CREATE SEQUENCE IF NOT EXISTS emendas_sequencial_seq;

CREATE TABLE IF NOT EXISTS emendas_parlamentares (
  id            SERIAL PRIMARY KEY,
  sequencial    BIGINT NOT NULL UNIQUE DEFAULT nextval('emendas_sequencial_seq'),
  unidade_id    INTEGER NOT NULL REFERENCES unidades(id),
  numero_emenda VARCHAR(60) NOT NULL,
  descricao     TEXT,
  parlamentar   VARCHAR(255) NOT NULL,
  tipo          VARCHAR(10) NOT NULL,
  ativo         BOOLEAN NOT NULL DEFAULT true,
  criado_por    INTEGER REFERENCES usuarios(id),
  criado_em     TIMESTAMP NOT NULL DEFAULT NOW(),
  atualizado_em TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT emenda_tipo_valido CHECK (tipo IN ('municipal', 'estadual', 'federal'))
);

ALTER SEQUENCE emendas_sequencial_seq OWNED BY emendas_parlamentares.sequencial;

-- O mesmo número oficial não pode estar ativo duas vezes para o mesmo tipo
-- (comparação sem diferenciar maiúsculas/espaços nas pontas)
CREATE UNIQUE INDEX IF NOT EXISTS idx_emendas_numero_tipo_ativas
  ON emendas_parlamentares (tipo, lower(btrim(numero_emenda)))
  WHERE ativo = true;

CREATE INDEX IF NOT EXISTS idx_emendas_unidade ON emendas_parlamentares (unidade_id) WHERE ativo = true;

-- Contrato pode indicar a emenda que é fonte do recurso
ALTER TABLE contratos
  ADD COLUMN IF NOT EXISTS emenda_id INTEGER REFERENCES emendas_parlamentares(id);
CREATE INDEX IF NOT EXISTS idx_contratos_emenda ON contratos (emenda_id) WHERE emenda_id IS NOT NULL;

-- Histórico da unidade passa a aceitar eventos de emenda
DO $$
DECLARE c TEXT;
BEGIN
  SELECT conname INTO c
    FROM pg_constraint
   WHERE conrelid = 'unidade_historico'::regclass AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%tipo_evento%'
   LIMIT 1;
  IF c IS NOT NULL THEN
    EXECUTE format('ALTER TABLE unidade_historico DROP CONSTRAINT %I', c);
  END IF;
  ALTER TABLE unidade_historico ADD CONSTRAINT unidade_historico_tipo_evento_check
    CHECK (tipo_evento IN ('criacao','edicao','contrato','aditivo','meta','obrigacao',
                           'anexo','centro_custo','emenda','outro'));
END $$;
