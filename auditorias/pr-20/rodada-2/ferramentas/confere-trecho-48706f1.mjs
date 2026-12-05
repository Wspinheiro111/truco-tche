// node confere-trecho-48706f1.mjs <repo>
// Fora do trecho da Home, client/src/game/legacyMarkup.ts tem de ser idêntico byte a byte ao de 48706f1 (base auditada do PR #20).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const repo = process.argv[2] || '.';
const decode = src => JSON.parse(src.slice(src.indexOf('=') + 1).trim().replace(/;$/, ''));
const cut = html => { const a = html.indexOf('<!-- ══ HOME ══ -->'); const b = html.indexOf('<section class="scr" id="ai-selection"'); if (a < 0 || b < a) throw new Error('marcas não encontradas'); return { fora: html.slice(0, a) + '\u0000' + html.slice(b), trecho: html.slice(a, b) }; };
const base = cut(decode(execFileSync('git', ['-C', repo, 'show', '48706f1:client/src/game/legacyMarkup.ts'], { encoding: 'utf8', maxBuffer: 1e8 })));
const head = cut(decode(readFileSync(`${repo}/client/src/game/legacyMarkup.ts`, 'utf8')));
const raw = readFileSync(`${repo}/client/src/game/legacyMarkup.ts`, 'utf8');
console.log(JSON.stringify({ base: '48706f1', foraDoTrechoIgual: base.fora === head.fora, bytesFora: Buffer.byteLength(head.fora) - 1, trechoBase: base.trecho.length, trechoAgora: head.trecho.length, linhas: raw.split('\n').filter(Boolean).length }));
