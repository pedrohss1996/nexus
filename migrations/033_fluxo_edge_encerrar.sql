-- Transição "Encerrar o processo": uma saída de etapa pode concluir o processo
-- em vez de levar a outra etapa (ex.: "Se reprovado → encerra"). Antes era
-- preciso criar uma etapa final só para isso, e alguém ainda tinha de agir nela.
-- etapa_destino_id NULL = encerra; o desfecho segue a decisão tomada.
ALTER TABLE fluxo_edges ALTER COLUMN etapa_destino_id DROP NOT NULL;
