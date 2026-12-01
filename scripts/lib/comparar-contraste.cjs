// Compara os problemas de contraste de uma rodada no PR com os da mesma rodada na base.
//
// Cada problema carrega a identidade do elemento medido (`el`: caminho estável no DOM a
// partir da área medida, por exemplo "r0>div:2>span:1") e o texto completo (`text`).
// Um problema do PR só é pré-existente quando a base tem o MESMO elemento, na mesma
// verificação, tema, largura e tipo de medida, com o mesmo texto completo e contraste
// igual ou pior. Dois elementos com o mesmo texto têm caminhos diferentes e nunca se
// confundem. Se a mesma chave aparecer mais de uma vez, as ocorrências são pareadas pela
// ordem, sem sobrescrever nenhuma.
const TOLERANCE = 0.01;

const elementKey = (r, p) => [r.id, r.theme, r.width, p.kind, p.el].join('|');

function classify(baseResults, headResults) {
  const base = new Map();
  for (const r of baseResults) {
    for (const p of r.problems || []) {
      const k = elementKey(r, p);
      if (!base.has(k)) base.set(k, []);
      base.get(k).push(p);
    }
  }
  const used = new Map();
  const preexisting = [];
  const regressions = [];
  for (const r of headResults) {
    if (r.ok) continue;
    const own = [];
    for (const p of r.problems || []) {
      const k = elementKey(r, p);
      const i = used.get(k) || 0;
      used.set(k, i + 1);
      const b = (base.get(k) || [])[i];
      const same = b && p.el && b.text === p.text && p.ratio >= b.ratio - TOLERANCE;
      if (same) preexisting.push({ ...p, id: r.id, theme: r.theme, width: r.width, baseRatio: b.ratio });
      else own.push({ ...p, baseRatio: b ? b.ratio : null });
    }
    // Falha sem nenhum problema de contraste (lista vazia, aviso cobrindo botão,
    // mensagem errada) nunca é pré-existente.
    if (own.length > 0 || !(r.problems || []).length) regressions.push({ id: r.id, theme: r.theme, width: r.width, detail: r.detail, own });
  }
  return { preexisting, regressions };
}

module.exports = { classify, elementKey, TOLERANCE };
