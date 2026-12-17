# Imagem do backup diário (mysqldump + tar validados) e do teste de restauração (mesmo critério de conjunto válido). Publicada pelo mesmo workflow da imagem do jogo.
# Leva também a ferramenta do operador para a chave do Resend (chave-resend.sh), que não roda sozinha: só por docker run.
FROM mysql:8.4
COPY backup.sh conjunto.sh restaurar-teste.sh chave-resend.sh /usr/local/bin/
RUN chmod 0755 /usr/local/bin/backup.sh /usr/local/bin/restaurar-teste.sh /usr/local/bin/chave-resend.sh && chmod 0644 /usr/local/bin/conjunto.sh
ENTRYPOINT ["/usr/local/bin/backup.sh"]
