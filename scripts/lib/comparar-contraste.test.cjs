// node --test scripts/lib/comparar-contraste.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const { classify } = require('./comparar-contraste.cjs');

const row = (problems, extra = {}) => ({ id: 'contraste da chave de torneio', theme: 'claro', width: 390, ok: false, detail: '', problems, ...extra });
const p = (el, text, ratio) => ({ el, text, ratio, min: 4.5, kind: 'texto' });

test('dois elementos com o mesmo texto: a piora de um deles não é mascarada pelo outro', () => {
  const base = [row([p('r0>div:1', 'vs', 4.2), p('r0>div:2', 'vs', 2.0)])];
  const head = [row([p('r0>div:1', 'vs', 3.0), p('r0>div:2', 'vs', 2.0)])];
  const { preexisting, regressions } = classify(base, head);
  assert.strictEqual(preexisting.length, 1);
  assert.strictEqual(preexisting[0].el, 'r0>div:2');
  assert.strictEqual(regressions.length, 1);
  assert.deepStrictEqual(regressions[0].own.map(x => [x.el, x.ratio, x.baseRatio]), [['r0>div:1', 3.0, 4.2]]);
});

test('ordem invertida na base não muda o pareamento', () => {
  const base = [row([p('r0>div:2', 'vs', 2.0), p('r0>div:1', 'vs', 4.2)])];
  const head = [row([p('r0>div:1', 'vs', 3.0), p('r0>div:2', 'vs', 2.0)])];
  assert.strictEqual(classify(base, head).regressions.length, 1);
});

test('elemento que passava na base e agora falha é regressão', () => {
  const { regressions } = classify([row([])], [row([p('r0>div:1', 'vs', 3.0)])]);
  assert.strictEqual(regressions.length, 1);
});

test('texto longo: a identidade é o elemento e o texto completo, não 40 caracteres', () => {
  const longA = 'A prévia aparece depois de escolher o arquivo de imagem';
  const longB = 'A prévia aparece depois de escolher o arquivo de vídeo';
  const base = [row([p('r0>div:3', longA, 3.29)])];
  const head = [row([p('r0>div:3', longB, 3.29)])];
  assert.strictEqual(classify(base, head).regressions.length, 1);
});

test('mesmo elemento, mesmo texto, contraste igual ou melhor é pré-existente', () => {
  const base = [row([p('r0>div:1', 'vs', 3.0)])];
  const head = [row([p('r0>div:1', 'vs', 3.5)])];
  const r = classify(base, head);
  assert.strictEqual(r.regressions.length, 0);
  assert.strictEqual(r.preexisting.length, 1);
});

test('mesma chave repetida: pareia pela ordem, sem sobrescrever', () => {
  const base = [row([p('r0>div:1', 'vs', 2.0), p('r0>div:1', 'vs', 4.0)])];
  const head = [row([p('r0>div:1', 'vs', 2.0), p('r0>div:1', 'vs', 3.0)])];
  assert.strictEqual(classify(base, head).regressions.length, 1);
});

test('falha sem problemas de contraste (por exemplo lista vazia) nunca é pré-existente', () => {
  const r = classify([row([])], [row([], { detail: '0 área(s), 0 itens medidos' })]);
  assert.strictEqual(r.regressions.length, 1);
});
