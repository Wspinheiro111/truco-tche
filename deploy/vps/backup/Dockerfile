# Imagem do backup diário (mysqldump + tar validados) e do teste de restauração (mesmo critério de conjunto válido). Publicada pelo mesmo workflow da imagem do jogo.
# Leva também a ferramenta do operador para a chave do Resend (chave-resend.sh), que não roda sozinha: só por docker run.
FROM mysql:8.4
# flock (pacote util-linux-core do repositório do próprio Oracle Linux da imagem): a trava da chave-resend.sh
# (P2-079-R2-02). Só o repositório base: a construção não depende do repositório do MySQL. Sem flock, a imagem não sai.
RUN microdnf -y --disablerepo='*' --enablerepo=ol9_baseos_latest install util-linux-core \
 && microdnf clean all \
 && flock --version
COPY backup.sh conjunto.sh restaurar-teste.sh chave-resend.sh /usr/local/bin/
RUN chmod 0755 /usr/local/bin/backup.sh /usr/local/bin/restaurar-teste.sh /usr/local/bin/chave-resend.sh && chmod 0644 /usr/local/bin/conjunto.sh
ENTRYPOINT ["/usr/local/bin/backup.sh"]
