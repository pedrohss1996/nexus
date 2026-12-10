-- ============================================================================
-- Migration 032: PDF anexado à comunicação interna (notificações)
-- ============================================================================
-- Além da imagem, o comunicado pode levar um PDF. anexo_url aponta para
-- /uploads/notificacoes/<arquivo>; anexo_nome guarda o nome original para
-- exibir e baixar.
-- ============================================================================

ALTER TABLE notificacoes
  ADD COLUMN IF NOT EXISTS anexo_url  VARCHAR(500),
  ADD COLUMN IF NOT EXISTS anexo_nome VARCHAR(255);
