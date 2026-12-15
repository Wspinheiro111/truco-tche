# Conciliação periódica dos Pix: operação

A conciliação não roda sozinha: é acionada pelo painel do admin (`pilas.adminReconcilePix`). A segurança financeira não depende dela (crédito e estorno são idempotentes e transacionais); ela recupera o que um aviso perdido deixou para trás.

| Item | Definição |
|---|---|
| Frequência | A cada 15 min nos primeiros 7 dias após a publicação; depois 1 vez por hora. Cada intenção tem a sua espera própria (10 min dobrando, teto de 6 h; pagamento creditado é reconferido 1 vez por dia), então chamar mais vezes não repete consultas à toa. |
| Quem aciona | Will (ou quem ele indicar) pelo painel, até haver agendador. Para automatizar sem infraestrutura nova: um cron da Manus chamando o mesmo procedimento autenticado como admin. |
| O que olhar depois | `pilas.adminPixDivergences`: lista as intenções com `needsReview`. O resumo da conciliação traz `divergent`, `failed`, `escalated`, `notFound`. |
| Alerta | Qualquer um destes pede ação humana no mesmo dia: `divergent > 0`, `escalated > 0` (intenção com mais de 30 dias sem resolução), ou `failed` repetido por 3 execuções seguidas (Mercado Pago fora do ar ou credencial errada). |
| Resolução | Divergência: conferir o pagamento no painel do Mercado Pago; creditar ou estornar pelas rotinas existentes (nenhuma regra financeira é aplicada automaticamente a divergência). |
| Limite declarado | A janela automática é de 30 dias; depois disso a intenção sem resolução vai para a revisão do admin (`escalated`) em vez de sumir. Um estorno de um pagamento já creditado, com aviso perdido e mais de 30 dias, só é pego se o Mercado Pago reenviar o aviso: isso depende de homologação. |
| Privacidade | Cada conciliação também limpa o e-mail do pagador guardado nos Pix de contas desativadas (`scrubRemovedAccountPayerEmails`). |
