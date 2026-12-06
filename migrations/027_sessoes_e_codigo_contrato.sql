-- ============================================================================
-- Migration 027: revogação de sessões e código de contrato por unidade
-- ============================================================================
-- 1) usuarios.token_version: número gravado dentro do JWT no login. Ao trocar a
--    senha, desativar o usuário ou sair (logout), o número é incrementado e
--    todo token emitido antes deixa de valer — antes um JWT roubado continuava
--    válido por 24h mesmo depois da troca de senha.
--
-- 2) contratos.codigo: a unicidade passa a ser por unidade. Cada unidade tem
--    sua própria numeração (CTR-0001, CTR-0002...), gerada sob advisory lock
--    em Contrato.criar. Antes o próximo código era "último id + 1" global, sem
--    trava: dois cadastros simultâneos geravam o mesmo código e um falhava.
--    COALESCE porque contratos antigos podem estar sem unidade (NULL), e o
--    índice único trata NULLs como distintos.
--
-- 3) contrato_aditivos guarda os valores do contrato ANTES do aditivo, para que
--    excluir o aditivo mais recente desfaça o que ele alterou. Aditivos antigos
--    ficam com reversivel = false: excluí-los remove só o registro.
-- ============================================================================

ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 0;

ALTER TABLE contratos DROP CONSTRAINT IF EXISTS contratos_codigo_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_contratos_unidade_codigo
  ON contratos (COALESCE(unidade_id, 0), codigo);

ALTER TABLE contrato_aditivos ADD COLUMN IF NOT EXISTS valor_total_anterior NUMERIC(14,2);
ALTER TABLE contrato_aditivos ADD COLUMN IF NOT EXISTS data_termino_anterior DATE;
ALTER TABLE contrato_aditivos ADD COLUMN IF NOT EXISTS reversivel BOOLEAN NOT NULL DEFAULT false;
