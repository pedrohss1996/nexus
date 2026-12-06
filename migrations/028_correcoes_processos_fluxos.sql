-- ============================================================================
-- Migration 028: correções de regra de negócio em fluxos, processos,
-- assinaturas, protocolos e auditoria
-- ============================================================================
-- Idempotente: pode rodar mais de uma vez sem efeito colateral. Só normaliza
-- dados que estavam num estado sabidamente errado; nada é apagado.
-- ============================================================================

-- ── 1. Condição das transições (fluxo_edges.condicao_tipo) ──────────────────
-- O editor só gravava o rótulo ("Sim"/"Não") e nunca a condição, que ficava no
-- default 'sempre'. Resultado: "Reprovar" seguia o mesmo caminho de "Aprovar".
-- Deriva a condição do rótulo para as transições já desenhadas.
UPDATE fluxo_edges
   SET condicao_tipo = 'aprovado'
 WHERE COALESCE(condicao_tipo, 'sempre') = 'sempre'
   AND lower(trim(COALESCE(label, ''))) IN ('sim', 'aprovado', 'aprovar', 'se aprovado');

UPDATE fluxo_edges
   SET condicao_tipo = 'reprovado'
 WHERE COALESCE(condicao_tipo, 'sempre') = 'sempre'
   AND lower(trim(COALESCE(label, ''))) IN ('não', 'nao', 'reprovado', 'reprovar', 'rejeitado', 'se reprovado');

UPDATE fluxo_edges SET condicao_tipo = 'sempre' WHERE condicao_tipo IS NULL;

-- ── 2. Tipo de ação das etapas ──────────────────────────────────────────────
-- O editor gravava 'parecer' e o motor esperava 'parecer_tecnico': a etapa de
-- parecer não pedia decisão. Valor canônico: 'parecer_tecnico'.
UPDATE fluxo_etapas SET tipo_acao = 'parecer_tecnico' WHERE tipo_acao = 'parecer';

-- Etapa do tipo "Assinatura Digital" sempre exige documento assinado
UPDATE fluxo_etapas SET exige_assinatura = true
 WHERE tipo_acao = 'assinatura_digital' AND exige_assinatura IS DISTINCT FROM true;

-- ── 3. Fluxos por unidade ───────────────────────────────────────────────────
-- A coluna já existe (022). Completa o backfill dos que ficaram sem unidade
-- quando todos os grupos usados nas etapas são de uma única unidade; os demais
-- continuam NULL = fluxo compartilhado (visível em todas as unidades).
ALTER TABLE fluxos ADD COLUMN IF NOT EXISTS unidade_id INTEGER REFERENCES unidades(id);
CREATE INDEX IF NOT EXISTS idx_fluxos_unidade ON fluxos(unidade_id);

UPDATE fluxos f
   SET unidade_id = sub.unidade_id
  FROM (
    SELECT e.fluxo_id, MIN(g.unidade_id) AS unidade_id
      FROM fluxo_etapas e
      JOIN grupos g ON g.id = e.proprietario_id
     GROUP BY e.fluxo_id
    HAVING COUNT(DISTINCT g.unidade_id) = 1
  ) sub
 WHERE f.id = sub.fluxo_id AND f.unidade_id IS NULL;

-- ── 4. Documento gerado vinculado ao processo ───────────────────────────────
ALTER TABLE documentos_gerados ADD COLUMN IF NOT EXISTS processo_id INTEGER REFERENCES processos(id);
CREATE INDEX IF NOT EXISTS idx_documentos_gerados_processo
  ON documentos_gerados(processo_id) WHERE processo_id IS NOT NULL;

-- ── 5. Aviso de tarefa atrasada (uma vez por tarefa) ────────────────────────
ALTER TABLE processo_etapas ADD COLUMN IF NOT EXISTS notificada_atraso_em TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_processo_etapas_atraso_pendente
  ON processo_etapas(prazo)
  WHERE status = 'pendente' AND notificada_atraso_em IS NULL;

-- ── 6. Auditoria em banco ───────────────────────────────────────────────────
-- A tabela existe desde a 001, mas ninguém escrevia nela. Garante a estrutura
-- e os índices de consulta usados pela trilha.
CREATE TABLE IF NOT EXISTS auditoria (
  id               SERIAL PRIMARY KEY,
  usuario_id       INTEGER REFERENCES usuarios(id),
  acao             VARCHAR(100) NOT NULL,
  tabela           VARCHAR(100),
  registro_id      INTEGER,
  dados_anteriores JSONB,
  dados_novos      JSONB,
  ip               VARCHAR(45),
  user_agent       TEXT,
  criado_em        TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_auditoria_usuario   ON auditoria(usuario_id);
CREATE INDEX IF NOT EXISTS idx_auditoria_criado_em ON auditoria(criado_em);
CREATE INDEX IF NOT EXISTS idx_auditoria_acao      ON auditoria(acao);
CREATE INDEX IF NOT EXISTS idx_auditoria_registro  ON auditoria(tabela, registro_id);

-- ── 7. Status do protocolo ──────────────────────────────────────────────────
-- Passa a existir 'recebido' (tramitação recebida na unidade de destino) e
-- 'concluido' (atendimento encerrado, antes do arquivamento).
ALTER TABLE protocolos DROP CONSTRAINT IF EXISTS status_valido;
ALTER TABLE protocolos ADD CONSTRAINT status_valido CHECK (
  status IN ('aguardando', 'em_tramite', 'recebido', 'concluido', 'arquivado', 'cancelado')
);

-- Uma só tramitação pendente por protocolo: duas abertas ao mesmo tempo
-- deixavam o protocolo em dois lugares. Só cria o índice se os dados atuais já
-- respeitam a regra — senão avisa e deixa para correção manual.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM tramitacoes WHERE status = 'pendente'
    GROUP BY protocolo_id HAVING COUNT(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tramitacoes_pendente_unica
      ON tramitacoes(protocolo_id) WHERE status = 'pendente';
  ELSE
    RAISE NOTICE 'Há protocolos com mais de uma tramitação pendente: índice único não criado.';
  END IF;
END $$;

-- ── 8. Numeração de processo ────────────────────────────────────────────────
-- A geração passa a ser serializada por advisory lock; o índice único é a
-- rede de segurança. Só é criado se não houver duplicados já gravados.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM processos WHERE numero_processo IS NOT NULL
    GROUP BY numero_processo HAVING COUNT(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_processos_numero_unico
      ON processos(numero_processo) WHERE numero_processo IS NOT NULL;
  ELSE
    RAISE NOTICE 'Há números de processo duplicados: índice único não criado.';
  END IF;
END $$;
