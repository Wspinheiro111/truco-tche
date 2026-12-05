# Mutação (testes que sabem falhar)

`mutacoes.py` troca, um por vez, um trecho do código (CSS, `homeLive.ts`, `homeFocusOrder.ts`, `GameApp.tsx`) por uma versão errada de propósito, roda `vitest run client/src/game`
e confere que **algum teste falha**. O arquivo é restaurado depois de cada tentativa (conferido: `git status` limpo no fim).

- `resultado-1-completo.log`: a lista inteira como estava (48 entradas): **47 mortas, 0 sobreviveram, 1 obsoleta**. A obsoleta (`css scroll-padding unconditional`) alterava um trecho
  do CSS que foi reorganizado depois (o espaço da barra de baixo passou a sumir pela mesma condição em que a barra solta).
- `resultado-2-reposicao.log`: duas entradas novas no lugar da obsoleta, escritas contra o CSS final (tirar o reset de `scroll-padding-bottom` do `max-height:520px` e do computador): **2 mortas**.
- Total do `mutacoes.py` entregue aqui: 49 entradas, **49 mortas, 0 sobreviveram, 0 obsoletas**.
- Os que sobreviviam numa revisão anterior (barra sem `wrap`, ordem das áreas do celular, ler `activeElement` depois de mover, comentário no lugar de `stop`, `outline:0`, rearme fixo de 24 h)
  agora aparecem como mortos na lista.
- Uso: `python3 mutacoes.py [filtro de nome]` (ajustar `R` para o caminho do repositório).
