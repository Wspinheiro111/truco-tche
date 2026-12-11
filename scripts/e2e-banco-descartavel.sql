-- Marca um banco como DESCARTÁVEL para os testes de ponta a ponta do patrocínio
-- (scripts/smoke-patrocinio-online.mjs e scripts/e2e-patrocinio.py).
-- NUNCA rode isto no banco de produção nem em cópia com dados de verdade:
-- com a marca, os scripts criam e apagam usuários, patrocinadores e partidas de teste.
SET NAMES utf8mb4;
CREATE TABLE IF NOT EXISTS `tt_banco_descartavel` (`texto` varchar(120) NOT NULL) DEFAULT CHARSET=utf8mb4;
DELETE FROM `tt_banco_descartavel`;
INSERT INTO `tt_banco_descartavel` (`texto`) VALUES ('banco descartável de teste do Truco Meu Galo: pode apagar');
