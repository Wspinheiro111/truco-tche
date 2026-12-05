import { execFileSync } from 'node:child_process';
const decode = src => JSON.parse(src.slice(src.indexOf('=') + 1).trim().replace(/;$/, ''));
const cut = html => { const a = html.indexOf('<!-- ══ HOME ══ -->'); const b = html.indexOf('<section class="scr" id="ai-selection"'); if (a < 0 || b < a) throw new Error('marcas'); return { fora: html.slice(0, a) + html.slice(b), trecho: html.slice(a, b) }; };
const get = rev => cut(decode(execFileSync('git', ['show', `${rev}:client/src/game/legacyMarkup.ts`], { encoding: 'utf8', maxBuffer: 1e8 })));
const base = get('48706f1'), main = get('origin/main'), main17 = get('072f3a8');
console.log(JSON.stringify({
  trechoHomeIgualBaseEMainAtual: base.trecho === main.trecho,
  trechoHomeIgualBaseEMain072f3a8: base.trecho === main17.trecho,
  foraDoTrechoIgualBaseEMainAtual: base.fora === main.fora,
  bytesForaBase: Buffer.byteLength(base.fora), bytesForaMainAtual: Buffer.byteLength(main.fora),
}));
