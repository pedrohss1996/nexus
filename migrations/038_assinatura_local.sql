-- Assinatura digital: cidade/UF de quem assinou (localizada pelo IP na hora
-- da assinatura, ver services/assinatura/geo.js). Vai para o carimbo.
ALTER TABLE assin_campo ADD COLUMN IF NOT EXISTS cidade VARCHAR(120);
ALTER TABLE assin_campo ADD COLUMN IF NOT EXISTS uf VARCHAR(40);
ALTER TABLE assin_campo ADD COLUMN IF NOT EXISTS pais VARCHAR(2);
