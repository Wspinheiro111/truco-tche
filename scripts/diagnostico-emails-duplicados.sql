-- Diagnóstico de e-mails repetidos em users (P2-17-12). Só leitura: não apaga, não
-- junta e não altera nenhuma conta. Rode num banco de cópia ou com um usuário só de
-- leitura. Não mostra os endereços, só os ids das contas e um resumo de cada uma.
--
-- Por que antes de qualquer índice único: users.email tem só um índice comum. Se houver
-- repetidos, um ALTER TABLE ... ADD UNIQUE falha (ou, pior, obriga a escolher uma conta).
-- O código desta rodada já impede repetidos novos (trava por e-mail) e recusa login,
-- recuperação e vínculo quando o e-mail está em mais de uma conta. Com este resultado
-- vazio em produção, um índice único pode vir numa migração futura, à parte.

-- 1) Quantos endereços repetidos (ignorando maiúsculas e espaços nas pontas).
SELECT COUNT(*) AS enderecos_repetidos, COALESCE(SUM(contas), 0) AS contas_envolvidas
FROM (
  SELECT LOWER(TRIM(email)) AS e, COUNT(*) AS contas
  FROM users
  WHERE email IS NOT NULL AND email <> ''
  GROUP BY LOWER(TRIM(email))
  HAVING COUNT(*) > 1
) repetidos;

-- 2) As contas de cada endereço repetido, sem o endereço: um grupo por linha.
SELECT
  SHA2(LOWER(TRIM(ANY_VALUE(email))), 256) AS grupo,
  GROUP_CONCAT(id ORDER BY id) AS ids,
  GROUP_CONCAT(loginMethod ORDER BY id) AS metodos,
  GROUP_CONCAT(IF(pinHash IS NULL, 'sem-senha', 'com-senha') ORDER BY id) AS senhas,
  GROUP_CONCAT(IF(emailVerifiedAt IS NULL, 'nao-confirmado', 'confirmado') ORDER BY id) AS confirmacao,
  GROUP_CONCAT(COALESCE(DATE(lastSignedIn), '-') ORDER BY id) AS ultimo_login
FROM users
WHERE email IS NOT NULL AND email <> ''
GROUP BY LOWER(TRIM(email))
HAVING COUNT(*) > 1
ORDER BY MIN(id);

-- 3) E-mails gravados com maiúsculas ou espaços (o código novo grava sempre em
--    minúsculas e compara assim).
SELECT COUNT(*) AS emails_fora_do_padrao
FROM users
WHERE email IS NOT NULL AND CAST(email AS BINARY) <> CAST(LOWER(TRIM(email)) AS BINARY);
