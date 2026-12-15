# Imagem do backup diário (mysqldump + tar validados). Publicada pelo mesmo workflow da imagem do jogo.
FROM mysql:8.4
COPY backup.sh /usr/local/bin/backup.sh
RUN chmod 0755 /usr/local/bin/backup.sh
ENTRYPOINT ["/usr/local/bin/backup.sh"]
