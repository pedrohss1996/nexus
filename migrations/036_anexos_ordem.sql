-- Ordem dos anexos do processo, definida arrastando na aba Anexos.
-- É a ordem usada no PDF único e no ZIP. Anexos antigos entram na ordem em que
-- foram enviados; novos vão para o fim (ordem = maior + 1).
ALTER TABLE anexos ADD COLUMN IF NOT EXISTS ordem INTEGER;

UPDATE anexos a
   SET ordem = n.pos
  FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY processo_id ORDER BY criado_em, id) AS pos
          FROM anexos
         WHERE processo_id IS NOT NULL) n
 WHERE n.id = a.id AND a.ordem IS NULL;

CREATE INDEX IF NOT EXISTS idx_anexos_processo_ordem ON anexos (processo_id, ordem) WHERE processo_id IS NOT NULL;
