"""Mutação: cada linha troca um trecho do código/CSS por uma versão errada, roda a suíte de client/src/game e confere que algum teste falha.
Rodada 3: a lista da rodada 2 (49), os mutantes do placar possível (prefixo "placar:" e "formato:"), os da ponte jogo/servidor ("ponte:") e os do texto
do jogo em que a conta do placar se apoia ("motor:", incluindo as formas de esconder uma gravação que a revisão independente apontou), e as "desvio:", que
recriam, uma a uma, as classes de desvio que a revisão adversarial (workflow de 91 agentes) mostrou passar pelos testes de texto da versão anterior. TODOS rodam numa
CÓPIA do repositório (/tmp/arena/mut-engine): nenhum arquivo real é editado, nem o do jogo, nem os da Home. Os "equivalente:" mudam só formatação ou
comentário: devem SOBREVIVER (os testes leem o código sem comentário e sem espaço sobrando).
Uso: REPO=<repositório> python3 mutacoes.py [filtro de nome]   (TESTES_ANTIGOS=<commit> usa o arquivo de testes daquele commit)"""
import subprocess, shutil, json, sys, os, re
R=os.environ.get('REPO', os.getcwd())
G=R+'/client/src/game/'
env=dict(os.environ, VAPID_PUBLIC_KEY='A'*60)
SCR='/tmp/arena/mut-engine-r5'
def E(name,old,new,survive=False):
    return (name,SCR+'/client/public/game-runtime.js',old,new,{'cwd':SCR,'files':['client/src/game/homeLive.test.ts','client/src/game/homeEngineCensus.test.ts'],'survive':survive})
def vitest(cwd=None,files=None):
    r=subprocess.run(['npx','vitest','run']+(files or ['client/src/game']),cwd=cwd or R,env=env,capture_output=True,text=True,timeout=300)
    out=r.stdout+r.stderr
    m=re.search(r'Tests\s+(?:(\d+) failed \| )?(\d+) passed',out)
    failed=int(m.group(1) or 0) if m else -1
    names=re.findall(r'^\s*×\s+(.+?)\s+\d+ms',out,re.M)
    return failed,names,out
def mutate(path, old, new, count=1, which=0):
    s=open(path,encoding='utf8').read()
    assert old in s, (path, old[:60])
    if which==0:
        t=s.replace(old,new,count)
    else:
        parts=s.split(old); assert len(parts)>which, 'occurrence'
        t=old.join(parts[:which])+new+old.join(parts[which:]) if False else None
        idx=-1
        for _ in range(which+1): idx=s.index(old, idx+1)
        t=s[:idx]+new+s[idx+len(old):]
    return s,t
_A="const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"
def X(name,extra,survive=False):
    """Mutante do jogo: o trecho extra entra logo depois da gravação do truco da mão."""
    return E(name,_A,_A+extra,survive)
def H(name,old,new,survive=False,path='homeLive.ts'):
    """Mutante dos módulos do cliente: roda só o arquivo de testes da Home, na cópia."""
    return (name,G+path,old,new,{'files':['client/src/game/homeLive.test.ts','client/src/game/homeEngineCensus.test.ts'],'survive':survive})
MUT=[
 ('homeLive ts<=0 -> ts<0', G+'homeLive.ts','ts <= 0','ts < 0'),
 ('homeLive remove ts guard', G+'homeLive.ts','|| ts <= 0 ',''),
 ('homeLive charName trim check', G+'homeLive.ts','!charName.trim()','!charName'),
 ('homeLive days>30 -> >31', G+'homeLive.ts','days > 30','days > 31'),
 ('homeLive round->floor', G+'homeLive.ts','Math.round((startOfDay(now)','Math.floor((startOfDay(now)'),
 ('homeLive round->ceil', G+'homeLive.ts','Math.round((startOfDay(now)','Math.ceil((startOfDay(now)'),
 ('homeLive returned name not trimmed', G+'homeLive.ts','charName: charName.trim()','charName: charName'),
 ('homeLive find(isRecord)->[0]', G+'homeLive.ts','parsed.find(isRecord)','parsed[0]'),
 ('homeLive no initial midnight arm', G+'homeLive.ts','    armMidnight();\n    render();','    render();'),
 ('homeLive no clearTimeout', G+'homeLive.ts','if (midnight !== undefined) clearTimeout(midnight);',''),
 ('homeLive no rearm', G+'homeLive.ts','        schedule();\n        armMidnight();','        schedule();'),
 ('homeLive midnight no schedule', G+'homeLive.ts','        midnight = undefined;\n        schedule();','        midnight = undefined;'),
 ('homeLive readStorage catch -> readable', G+'homeLive.ts','} catch {\n    return { readable: false };\n  }\n}\n\nconst noop','} catch {\n    return { readable: true, raw: null };\n  }\n}\n\nconst noop'),
 ('homeLive unreadable parsed as null raw', G+'homeLive.ts','const profile = input.profile.readable ? parseProfile(input.profile.raw) : null;','const profile = parseProfile(input.profile.readable ? input.profile.raw : null);'),
 ('homeLive NaN wait', G+'homeLive.ts','return Number.isFinite(wait) ? Math.max(1000, wait) : 1000;','return Math.max(1000, wait);'),
 ('focus read after move', G+'homeFocusOrder.ts','''  const active = typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null);
  const hadFocus = !!active && node.contains(active);
  move();
  if (hadFocus) active?.focus?.({ preventScroll: true });''','''  move();
  const active = typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null);
  const hadFocus = !!active && node.contains(active);
  if (hadFocus) active?.focus?.({ preventScroll: true });'''),
 ('css base nav no wrap', G+'home.css','#home.hm .hm-nav{grid-area:nav;display:flex;flex-wrap:wrap;','#home.hm .hm-nav{grid-area:nav;display:flex;'),
 ('css desktop nav no wrap', G+'home.css','#home.hm .hm-nav{position:static;flex-wrap:wrap;','#home.hm .hm-nav{position:static;'),
 ('css nav-it basis rem', G+'home.css','flex:1 1 0px;min-width:max-content','flex:1 1 3.2rem;min-width:max-content'),
 ('css mobile areas nav on top', G+'home.css','grid-template-areas:"logo pills" "hello hello" "body body" "nav nav";','grid-template-areas:"logo pills" "nav nav" "hello hello" "body body";'),
 ('css focus outline 0', G+'home.css','#home.hm :focus-visible{outline:3px solid var(--hm-gold2);outline-offset:2px}','#home.hm :focus-visible{outline:0 solid var(--hm-gold2);outline-offset:2px}'),
 ('css scroll-padding reset missing (max-height:520px)', G+'home.css','  #home.hm .hm-nav{position:static}\n  #home.hm{scroll-padding-bottom:auto}\n}','  #home.hm .hm-nav{position:static}\n}'),
 ('css scroll-padding reset missing (desktop)', G+'home.css','  #home.hm{scroll-padding-bottom:auto}\n  #home.hm .hm-nav{position:static;flex-wrap:wrap;','  #home.hm .hm-nav{position:static;flex-wrap:wrap;'),
 ('css stack px again', G+'home.css','@media (max-width:22.4375em){','@media (max-width:359px){'),
 ('css chev not absolute', G+'home.css','.hm-chev{position:absolute;','.hm-chev{position:static;'),
 ('css train no wrap', G+'home.css','.hm-train{display:flex;flex-wrap:wrap;','.hm-train{display:flex;'),
 ('css 1600px again', G+'home.css','@media (min-width:100em){','@media (min-width:1600px){'),
 ('css desktop areas swapped', G+'home.css','grid-template-areas:"logo nav pills" "hello hello hello" "body body body"','grid-template-areas:"logo pills nav" "hello hello hello" "body body body"'),
 ('GameApp no stop focus order', G+'GameApp.tsx','      stopHomeFocusOrder();\n',''),
 ('GameApp install before mount', G+'GameApp.tsx','    mountLegacyScreens(hostRef.current);\n    const stopHomeLive = installHomeLive(hostRef.current);\n    const stopHomeFocusOrder = installHomeFocusOrder(hostRef.current);','    const stopHomeLive = installHomeLive(hostRef.current);\n    const stopHomeFocusOrder = installHomeFocusOrder(hostRef.current);\n    mountLegacyScreens(hostRef.current);'),
 ('GameApp no homelive stop', G+'GameApp.tsx','      stopHomeLive();\n',''),

 ('live rearm fixed 24h', G+'homeLive.ts','''    const armMidnight = (): void => {
      if (stopped) return;
      midnight = setTimeout(() => {
        midnight = undefined;
        schedule();
        armMidnight();
      }, msUntilNextDay(Date.now()));
    };''','''    let firstArm = true;
    const armMidnight = (): void => {
      if (stopped) return;
      const wait = firstArm ? msUntilNextDay(Date.now()) : 86_400_000;
      firstArm = false;
      midnight = setTimeout(() => {
        midnight = undefined;
        schedule();
        armMidnight();
      }, wait);
    };'''),
 ('live floor removed', G+'homeLive.ts','return Number.isFinite(wait) ? Math.max(1000, wait) : 1000;','return Number.isFinite(wait) ? wait : 1000;'),
 ('css no max-height padding reset', G+'home.css','  #home.hm .hm-nav{position:static}\n  #home.hm{scroll-padding-bottom:auto}\n}','  #home.hm .hm-nav{position:static}\n}'),
 ('css no desktop padding reset', G+'home.css','  #home.hm{scroll-padding-bottom:auto}\n  #home.hm .hm-nav{position:static;flex-wrap:wrap;','  #home.hm .hm-nav{position:static;flex-wrap:wrap;'),
 ('css no scroll-padding-top', G+'home.css','  scroll-padding-top:8px;\n',''),
 ('css scroll-padding-top 2px', G+'home.css','scroll-padding-top:8px','scroll-padding-top:2px'),
 ('css 520.01 pair back', G+'home.css','@media (max-height:520px){\n  #home.hm .hm-nav{position:static}\n  #home.hm{scroll-padding-bottom:auto}\n}','@media (max-height:520px){\n  #home.hm .hm-nav{position:static}\n}\n@media (min-height:520.01px){\n  #home.hm{scroll-padding-bottom:calc(6.8rem + 12px)}\n}'),
 ('css extra outline none', G+'home.css','#home.hm .hm-nav-here{','#home.hm .hm-btn:focus-visible{outline:none}\n#home.hm .hm-nav-here{'),
 ('css gold2 transparent', G+'home.css','--hm-gold2:#ffd977','--hm-gold2:transparent'),
 ('css stack 360px', G+'home.css','@media (max-width:22.4375em){','@media (max-width:360px){'),
 ('css container removed', G+'home.css','#home.hm .hm-prof{padding:14px;container-type:inline-size}','#home.hm .hm-prof{padding:14px}'),
 ('css container threshold 9rem', G+'home.css','calc(88px + 9.7rem - .02px)','calc(88px + 9rem - .02px)'),
 ('css chev top 50% in container', G+'home.css','  #home.hm .hm-chev{top:34px}','  #home.hm .hm-chev{top:50%}'),
 ('css tx basis not 100%', G+'home.css','  #home.hm .hm-prof-tx{flex-basis:100%}\n',''),
 ('css reserve changed', G+'home.css','padding:0 calc(.7rem + 8px) 0 0','padding:0 1.5rem 0 0'),
 ('GameApp comment stopHomeLive', G+'GameApp.tsx','      stopHomeLive();\n','      // stopHomeLive();\n'),
 ('GameApp comment stopHomeFocusOrder', G+'GameApp.tsx','      stopHomeFocusOrder();\n','      // stopHomeFocusOrder();\n'),
 ('css brace in string', G+'home.css','#home.hm .hm-tile-admin{','#home.hm .hm-tile-admin::after{content:"}"}\n#home.hm .hm-tile-admin{'),
 # ── Rodada 3: placar possível (parseLastMatch / isPossibleFinalScore), regra exata de 126 placares ──
 ('placar: winner >= target -> >', G+'homeLive.ts','    winner >= target &&\n','    winner > target &&\n'),
 ('placar: winner >= target removed', G+'homeLive.ts','    winner >= target &&\n',''),
 ('placar: winner <= target-1+MAX -> <', G+'homeLive.ts','winner <= target - 1 + MAX_AWARD &&','winner < target - 1 + MAX_AWARD &&'),
 ('placar: winner max +1', G+'homeLive.ts','winner <= target - 1 + MAX_AWARD &&','winner <= target + MAX_AWARD &&'),
 ('placar: winner max -1', G+'homeLive.ts','winner <= target - 1 + MAX_AWARD &&','winner <= target - 2 + MAX_AWARD &&'),
 ('placar: winner max removed', G+'homeLive.ts','    winner <= target - 1 + MAX_AWARD &&\n',''),
 ('placar: loser >= 0 -> > 0', G+'homeLive.ts','    loser >= 0 &&\n','    loser > 0 &&\n'),
 ('placar: loser >= 0 removed', G+'homeLive.ts','    loser >= 0 &&\n',''),
 ('placar: loser <= target-1 -> <= target', G+'homeLive.ts','    loser <= target - 1\n','    loser <= target\n'),
 ('placar: loser <= target-1 -> <', G+'homeLive.ts','    loser <= target - 1\n','    loser < target - 1\n'),
 ('placar: loser <= target-1 -> target-2', G+'homeLive.ts','    loser <= target - 1\n','    loser <= target - 2\n'),
 ('placar: loser max removed', G+'homeLive.ts','    loser >= 0 &&\n    loser <= target - 1\n','    loser >= 0\n'),
 ('placar: max award 5', G+'homeLive.ts','const MAX_AWARD = 6;','const MAX_AWARD = 5;'),
 ('placar: max award 7', G+'homeLive.ts','const MAX_AWARD = 6;','const MAX_AWARD = 7;'),
 ('placar: variant 16', G+'homeLive.ts','const TARGET_VARIANT_15 = 15;','const TARGET_VARIANT_15 = 16;'),
 ('placar: variant 14', G+'homeLive.ts','const TARGET_VARIANT_15 = 15;','const TARGET_VARIANT_15 = 14;'),
 ('placar: union -> intersection', G+'homeLive.ts','reachableWith(TARGET_1V1, winner, loser) || reachableWith(TARGET_VARIANT_15, winner, loser)','reachableWith(TARGET_1V1, winner, loser) && reachableWith(TARGET_VARIANT_15, winner, loser)'),
 ('placar: only target 12', G+'homeLive.ts','reachableWith(TARGET_1V1, winner, loser) || reachableWith(TARGET_VARIANT_15, winner, loser)','reachableWith(TARGET_1V1, winner, loser)'),
 ('placar: only target 15', G+'homeLive.ts','reachableWith(TARGET_1V1, winner, loser) || reachableWith(TARGET_VARIANT_15, winner, loser)','reachableWith(TARGET_VARIANT_15, winner, loser)'),
 ('placar: target 12 twice', G+'homeLive.ts','reachableWith(TARGET_1V1, winner, loser) || reachableWith(TARGET_VARIANT_15, winner, loser)','reachableWith(TARGET_1V1, winner, loser) || reachableWith(TARGET_1V1, winner, loser)'),
 ('placar: mixed targets (caixa solta da primeira versao)', G+'homeLive.ts','reachableWith(TARGET_1V1, winner, loser) || reachableWith(TARGET_VARIANT_15, winner, loser)','winner >= TARGET_1V1 && winner <= TARGET_VARIANT_15 - 1 + MAX_AWARD && loser >= 0 && loser <= TARGET_VARIANT_15 - 1 && winner > loser'),
 ('placar: integer winner removed', G+'homeLive.ts','if (!Number.isInteger(winner) || !Number.isInteger(loser)) return false;','if (!Number.isInteger(loser)) return false;'),
 ('placar: integer loser removed', G+'homeLive.ts','if (!Number.isInteger(winner) || !Number.isInteger(loser)) return false;','if (!Number.isInteger(winner)) return false;'),
 ('placar: integer check || -> &&', G+'homeLive.ts','if (!Number.isInteger(winner) || !Number.isInteger(loser)) return false;','if (!Number.isInteger(winner) && !Number.isInteger(loser)) return false;'),
 ('placar: integer checks removed', G+'homeLive.ts','  if (!Number.isInteger(winner) || !Number.isInteger(loser)) return false;\n',''),
 ('placar: swapped args', G+'homeLive.ts','if (!isPossibleFinalScore(winner, loser)) return null;','if (!isPossibleFinalScore(loser, winner)) return null;'),
 ('placar: check disabled', G+'homeLive.ts','if (!isPossibleFinalScore(winner, loser)) return null;','if (false) return null;'),
 ('placar: rodada 2 rule restored', G+'homeLive.ts','if (!isPossibleFinalScore(winner, loser)) return null;','if (winner < TARGET_1V1 || winner <= loser) return null;'),
 ('placar: winner/loser picked by result inverted', G+'homeLive.ts','const winner = won ? mine : theirs;','const winner = won ? theirs : mine;'),
 ('placar: loser picked wrong', G+'homeLive.ts','const loser = won ? theirs : mine;','const loser = won ? mine : theirs;'),
 # formato do texto do placar
 ('formato: ^ removed', G+'homeLive.ts','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)$/;','const SCORE_FORMAT = /(0|[1-9]\\d?)×(0|[1-9]\\d?)$/;'),
 ('formato: $ removed', G+'homeLive.ts','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)$/;','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)/;'),
 ('formato: first number \\d{1,2}', G+'homeLive.ts','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)$/;','const SCORE_FORMAT = /^(\\d{1,2})×(0|[1-9]\\d?)$/;'),
 ('formato: second number \\d{1,2}', G+'homeLive.ts','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)$/;','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(\\d{1,2})$/;'),
 ('formato: both \\d{1,2} (rodada 2)', G+'homeLive.ts','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)$/;','const SCORE_FORMAT = /^(\\d{1,2})×(\\d{1,2})$/;'),
 ('equivalente: \\d? -> \\d* (3 algarismos passam de 20, o intervalo recusa)', G+'homeLive.ts','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)$/;','const SCORE_FORMAT = /^(0|[1-9]\\d*)×(0|[1-9]\\d*)$/;',{'survive':True}),
 ('equivalente: \\d? -> \\d{0,2} (3 algarismos passam de 20, o intervalo recusa)', G+'homeLive.ts','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)$/;','const SCORE_FORMAT = /^(0|[1-9]\\d{0,2})×(0|[1-9]\\d{0,2})$/;',{'survive':True}),
 ('formato: zero alternative removed (first)', G+'homeLive.ts','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)$/;','const SCORE_FORMAT = /^([1-9]\\d?)×(0|[1-9]\\d?)$/;'),
 ('formato: zero alternative removed (second)', G+'homeLive.ts','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)$/;','const SCORE_FORMAT = /^(0|[1-9]\\d?)×([1-9]\\d?)$/;'),
 ('formato: x also accepted', G+'homeLive.ts','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)$/;','const SCORE_FORMAT = /^(0|[1-9]\\d?)[×x](0|[1-9]\\d?)$/;'),
 ('formato: spaces around x accepted', G+'homeLive.ts','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)$/;','const SCORE_FORMAT = /^(0|[1-9]\\d?) ?× ?(0|[1-9]\\d?)$/;'),
 ('formato: multiline flag', G+'homeLive.ts','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)$/;','const SCORE_FORMAT = /^(0|[1-9]\\d?)×(0|[1-9]\\d?)$/m;'),
 ('formato: non-string coerced', G+'homeLive.ts','const points = typeof score === "string" ? SCORE_FORMAT.exec(score) : null;','const points = SCORE_FORMAT.exec(String(score));'),
 ('formato: any string type check removed', G+'homeLive.ts','const points = typeof score === "string" ? SCORE_FORMAT.exec(score) : null;','const points = SCORE_FORMAT.exec(score as string);'),
 # a ponte entre o jogo e o servidor (meta e tabela do truco)
 ('ponte: TARGET_1v1 15', G+'GameApp.tsx','  TARGET_1v1: TARGET_1V1,','  TARGET_1v1: 15,'),
 ('ponte: TT_TP table', G+'GameApp.tsx','  TT_TP: TRUCO_POINTS,','  TT_TP: { 1: 1, 2: 2, 3: 3, 4: 9 },'),
 # ── Rodada 3: o texto do jogo em que a conta se apoia (copia do repositório; o arquivo real do jogo não é tocado) ──
 E('motor: contra-flor 6 -> 7 (IA)', "TT_G.florChain.push('contra_flor');TT_G.flBet=6;", "TT_G.florChain.push('contra_flor');TT_G.flBet=7;"),
 E('motor: contra-flor 6 -> 7 (jogador)', "let bet=action==='flor'?3:action==='contra_flor'?6:Math.max(1,target-maxSc);", "let bet=action==='flor'?3:action==='contra_flor'?7:Math.max(1,target-maxSc);"),
 E('motor: flor 3 -> 4 (IA)', "TT_G.florChain=['flor'];TT_G.flBet=3;", "TT_G.florChain=['flor'];TT_G.flBet=4;"),
 E('motor: flor recusada resto 6 -> 9', "if(last==='contra_flor_resto') return 6;", "if(last==='contra_flor_resto') return 9;"),
 E('motor: flor recusada contra 3 -> 8', "if(last==='contra_flor')       return 3;", "if(last==='contra_flor')       return 8;"),
 E('motor: flor recusada padrao 3 -> 7', "  return 3;\n}", "  return 7;\n}"),
 E('motor: envido recusado falta 5 -> 9', "if(last==='falta_envido') return chain.length>=2?5:1;", "if(last==='falta_envido') return chain.length>=2?9:1;"),
 E('motor: envido recusado real 2 -> 7', "if(last==='real_envido')  return chain.length>=2?2:1;", "if(last==='real_envido')  return chain.length>=2?7:1;"),
 E('motor: envido recusado envido_envido 2 -> 9', "if(last==='envido_envido')return 2;", "if(last==='envido_envido')return 9;"),
 E('motor: envido recusado padrao 1 -> 9', "  return 1; // envido direct", "  return 9; // envido direct"),
 E('motor: IA sobe real envido +3 -> +5', "const newBet=TT_G.envBet+3;", "const newBet=TT_G.envBet+5;"),
 E('motor: jogador real envido prev+3 -> prev+6', "(prev===0?3:prev+3)", "(prev===0?3:prev+6)"),
 E('motor: jogador envido prev+2 -> prev+4', "(prev===0?2:prev+2)", "(prev===0?2:prev+4)"),
 E('motor: jogador contra-sobe +3 -> +5', "action==='real_envido'?TT_G.envBet+3:action==='falta_envido'?falta:TT_G.envBet+2", "action==='real_envido'?TT_G.envBet+5:action==='falta_envido'?falta:TT_G.envBet+2"),
 E('motor: jogador contra-sobe envido +2 -> +4', "action==='real_envido'?TT_G.envBet+3:action==='falta_envido'?falta:TT_G.envBet+2", "action==='real_envido'?TT_G.envBet+3:action==='falta_envido'?falta:TT_G.envBet+4"),
 E('motor: IA abre com 3 ou 2 -> 4 ou 2', "let bet=action==='real_envido'?3:2;", "let bet=action==='real_envido'?4:2;"),
 E('motor: falta da IA = target + maxSc', "  const falta=Math.max(1,target-maxSc);\n\n  // IA sobe de Envido", "  const falta=Math.max(1,target+maxSc);\n\n  // IA sobe de Envido"),
 E('motor: falta do jogador (menu) target+maxSc', "const falta=Math.max(1,target-maxSc), prev=TT_G.envBet;", "const falta=Math.max(1,target+maxSc), prev=TT_G.envBet;"),
 E('motor: falta do jogador (sobe) +5', "  const falta=Math.max(1,target-maxSc);\n  const newBet=action==='real_envido'", "  const falta=Math.max(1,target-maxSc)+5;\n  const newBet=action==='real_envido'"),
 E('motor: resto da flor +5', "resto=Math.max(1,target-maxSc);\n  TT_G.florChain=['flor']", "resto=Math.max(1,target-maxSc)+5;\n  TT_G.florChain=['flor']"),
 E('motor: maxSc com min (menu do envido)', "const target=TT_G.target,maxSc=Math.max(TT_G.score.ai,TT_G.score.hu);\n  const falta=Math.max(1,target-maxSc), prev=TT_G.envBet;", "const target=TT_G.target,maxSc=Math.min(TT_G.score.ai,TT_G.score.hu);\n  const falta=Math.max(1,target-maxSc), prev=TT_G.envBet;"),
 E('motor: falta com piso 1 -> 0', "const falta=Math.max(1,target-maxSc), prev=TT_G.envBet;", "const falta=Math.max(0,target-maxSc), prev=TT_G.envBet;"),
 E('motor: meta 12 -> 15 na abertura', "char:ch,target:TARGET_1v1,", "char:ch,target:15,"),
 E('motor: meta do deal 15 -> 16', "const target=(CFG&&CFG.variant15)?15:TARGET_1v1;", "const target=(CFG&&CFG.variant15)?16:TARGET_1v1;"),
 E('motor: envido aceito soma mais um', "TT_G.score[winner]+=TT_G.envBet;TT_G.envRes=true;", "TT_G.score[winner]+=TT_G.envBet+1;TT_G.envRes=true;"),
 E('motor: envido aceito soma o dobro', "TT_G.score[winner]+=TT_G.envBet;TT_G.envRes=true;", "TT_G.score[winner]+=TT_G.envBet*2;TT_G.envRes=true;"),
 E('motor: truco da mao no nivel seguinte', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl+1];TT_G.score[hw]+=pts;"),
 E('motor: ponto extra por chave aspas simples', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;TT_G.score['hu']+=3;"),
 E('motor: ponto extra por chave aspas duplas', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", 'const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;TT_G.score["ai"]+=3;'),
 E('motor: ponto extra por ++', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;TT_G.score.hu++;"),
 E('motor: ponto extra por ++ antes', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;++TT_G.score.ai;"),
 E('motor: ponto extra por atribuicao simples', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;TT_G.score.hu=TT_G.score.hu+3;"),
 E('motor: placar por apelido', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];const sc=TT_G.score;sc.hu+=3;TT_G.score[hw]+=pts;"),
 E('motor: aposta do envido somada aos poucos', "TT_G.envChain.push('real_envido');TT_G.envBet=newBet;", "TT_G.envChain.push('real_envido');TT_G.envBet+=newBet;"),
 E('motor: aposta da flor somada aos poucos', "TT_G.florChain=['flor'];TT_G.flBet=3;", "TT_G.florChain=['flor'];TT_G.flBet+=3;"),
 E('motor: IA sobe Real a partir de Real (guarda 1904)', "if(TT_G.lastEnvChal==='hu'&&last==='envido'&&pts>=28", "if(TT_G.lastEnvChal==='hu'&&(last==='envido'||last==='real_envido')&&pts>=28"),
 E('motor: IA sobe Falta a partir de Envido (guarda 1915)', "if(TT_G.lastEnvChal==='hu'&&last==='real_envido'&&pts>=30", "if(TT_G.lastEnvChal==='hu'&&(last==='envido'||last==='real_envido')&&pts>=30"),
 E('motor: IA sobe sem esperar o jogador (guarda 1904)', "if(TT_G.lastEnvChal==='hu'&&last==='envido'&&pts>=28", "if(last==='envido'&&pts>=28"),
 E('motor: jogador sobe de novo depois de Real', "if(lastCall==='envido'){\n      // Pode subir para Real Envido ou Falta Envido", "if(lastCall==='envido'||lastCall==='real_envido'){\n      // Pode subir para Real Envido ou Falta Envido"),
 E('motor: jogador canta duas vezes seguidas', "function humanEnvido(action){\n  if(TT_G.lastEnvChal==='hu')return;", "function humanEnvido(action){\n  if(false)return;"),
 E('motor: um decimo ponto de fim de partida', "renderScores();if(TT_G.score.hu>=TT_G.target){endGame('hu');return;}", "renderScores();if(TT_G.score.hu>=TT_G.target-1){endGame('hu');return;}"),
 E('motor: segunda gravacao do historico', "function saveMatchHistory(entry){", "function saveMatchHistory(entry){saveMatchHistory(entry);"),
 # Formas de esconder uma gravação do placar (apontadas pela revisão independente): o leitor tem de enxergá-las ou recusá-las
 E('motor: escrita escondida atrás de texto com /* e */', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+"const q9='/*';TT_G.score.hu+=9;const r9='*/';"),
 E('motor: escrita escondida atrás de texto de aspas duplas com /*', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+'const q9="/*";TT_G.score.hu+=9;const r9="*/";'),
 E('motor: escrita escondida atrás de regex com barras', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+'const r9=/\\//g;TT_G.score.hu+=9;'),
 E('motor: escrita por colchetes aninhados', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+"TT_G.score[['hu'][0]]+=9;"),
 E('motor: escrita por ++ antes, com chave montada', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+"++TT_G.score[hw];"),
 E('motor: escrita escondida atrás de texto com //', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+"const u9='http://x';TT_G.score.hu+=9;"),
 E('motor: escrita por nome montado TT_G[...]', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+"TT_G['sc'+'ore'].hu+=9;"),
 E('motor: escrita pelo apelido do jogo inteiro', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+'const g9=TT_G;g9.score.hu+=9;'),
 E('motor: escrita por desestruturação do jogo', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+'const {score:s9}=TT_G;s9.hu+=9;'),
 E('motor: escrita por desestruturação de array', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+'[TT_G.score.hu]=[99];'),
 E('motor: escrita por desestruturação de objeto', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+'({x:TT_G.score.hu}={x:99});'),
 E('motor: escrita por laço for-of', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+'for(TT_G.score.hu of [99]){}'),
 E('motor: escrita por Object.assign no placar', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+'Object.assign(TT_G.score,{hu:99});'),
 E('motor: escrita por Object.assign no jogo com placar novo', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+'Object.assign(TT_G,{score:{ai:0,hu:99}});'),
 E('motor: escrita pelo nome do jogo guardado em texto', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+"window['TT_G'].score.hu+=9;"),
 E('motor: escrita por eval', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+"eval('TT_G.score.hu+=9');"),
 E('motor: escrita por new Function', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+"new Function('TT_G.score.hu+=9')();"),
 E('motor: fim de partida chamado por apelido', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+"const e9=endGame;e9('hu');"),
 E('motor: fim de partida chamado por .call', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+"endGame.call(null,'hu');"),
 E('motor: segunda gravação de truco_hist', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+"localStorage.setItem('truco_hist','[]');"),
 E('motor: placar de partida resgatada sem passar pela regra', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;"+"Object.assign(TT_G,JSON.parse(localStorage.getItem('x')));"),
 E('motor: nova mão com placar', "  Object.assign(TT_G,{\n    target,pHand:ph,", "  Object.assign(TT_G,{\n    target,score:{ai:0,hu:0},pHand:ph,"),
 E('motor: nova mão com campo a mais', "  Object.assign(TT_G,{\n    target,pHand:ph,", "  Object.assign(TT_G,{\n    target,bonus:5,pHand:ph,"),
 E('motor: abertura com placar 1x0', "char:ch,target:TARGET_1v1,\n    score:{ai:0,hu:0},", "char:ch,target:TARGET_1v1,\n    score:{ai:1,hu:0},"),
 # ── Desvios que a revisão adversarial mostrou passar pelos testes de texto: a leitura pela árvore do analisador e o modelo de todas as partidas têm de pegá-los ──
 X('desvio: comentário de linha terminado por U+2028 esconde endGame e gravação', "// nota endGame('hu'); TT_G.score.ai+=9; "),
 X('desvio: comentário de linha terminado por U+2029 esconde gravação', "// nota TT_G.score.ai+=9; "),
 X('desvio: comentário de linha terminado por CR esconde gravação', "// nota\rTT_G.score.ai+=9;\r"),
 X('desvio: identificador TT_G com escape \\u', "TT\\u005fG.score.hu+=9;"),
 X('desvio: nome score com escape \\u', "TT_G.sc\\u006fre.hu+=9;"),
 X('desvio: alvo entre parênteses', "(TT_G.score.ai)+=9;"),
 X('desvio: gravação dentro de ${ }', "`${TT_G.score.hu+=9}`;"),
 X('desvio: gravação dentro de ${ } com espaços', "`${ TT_G.score.hu += 9 }`;"),
 X('desvio: endGame novo dentro de ${ }', "`${endGame('hu')}`;"),
 X('desvio: eval dentro de ${ }', "`${eval('TT_G.score.hu+=9')}`;"),
 X('desvio: eval indireto', "(0,eval)('TT_G.score.hu += 9');"),
 X('desvio: window.eval', "window.eval('TT_G.score.hu+=9');"),
 X('desvio: setTimeout com texto (gravação)', 'setTimeout("TT_G.score.hu+=9",0);'),
 X('desvio: setTimeout com texto (endGame)', 'setTimeout("endGame(\'hu\')",0);'),
 X('desvio: setTimeout com função achada por nome montado', "setTimeout(window['end'+'Game'].bind(null,'hu'),0);"),
 X('desvio: Function com texto montado em pedaços', "new Function('TT_G.score.'+'hu'+'+=9')();"),
 X('desvio: endGame por nome montado em window', "window['end'+'Game']('hu');"),
 X('desvio: endGame com escape \\u', "\\u0065ndGame('hu');"),
 X('desvio: saveMatchHistory com escape \\u e placar impossível', "\\u0073aveMatchHistory({ts:1,charName:'x',charAv:'x',score:'16×15',result:'win'});"),
 X('desvio: __baseEndGame com escape \\u', "\\u005f_baseEndGame('hu');"),
 X('desvio: segunda gravação de truco_hist com chave montada', "localStorage.setItem('truco_'+'hist','[]');"),
 X('desvio: segunda gravação de truco_hist com chave numa variável', "const k9='truco_hist';localStorage.setItem(k9,'[]');"),
 X('desvio: meta mexida por atribuição composta', "TT_G.target-=9;"),
 X('desvio: tabela de pontos do truco mexida', "TT_TP[4]=99;"),
 X('desvio: meta do 1x1 reatribuída', "TARGET_1v1=9;"),
 X('desvio: contador do perfil por colchetes', "TT_P['wins']++;"),
 X('desvio: Storage.prototype.setItem trocado', "Storage.prototype.setItem=function(k,v){};"),
 X('desvio: botão com onclick endGame num texto de modelo', "const b9=`<button onclick=\"endGame('ai')\">x</button>`;"),
 X('desvio: applyNetMove (código morto) religada com aposta de 99', "applyNetMove({action:'envido',bet:99});"),
 E('desvio: gravação do histórico dentro de um laço', "    saveMatchHistory({\n      ts:Date.now(),", "    for(let i9=0;i9<2;i9++)saveMatchHistory({\n      ts:Date.now(),"),
 E('desvio: horário do histórico negativo', "ts:Date.now(),charName:TT_G.char.name,", "ts:-Date.now(),charName:TT_G.char.name,"),
 E('desvio: chave result repetida no histórico', "result:winner==='hu'?'win':'lose',duration,", "result:winner==='hu'?'win':'lose',duration,result:'win',"),
 E('desvio: placar do histórico com espaços em volta do ×', "score:TT_G.score.hu+'×'+TT_G.score.ai,", "score:TT_G.score.hu+' × '+TT_G.score.ai,"),
 E('desvio: segunda declaração de função fixada (vale a última)', "function florRefusePts(){", "function florRefusePts(){return 99;}\nfunction florRefusePts(){"),
 E('desvio: apelido do placar por getter no objeto inicial', "char:ch,target:TARGET_1v1,\n    score:{ai:0,hu:0},", "char:ch,target:TARGET_1v1,get s9(){return this.score;},\n    score:{ai:0,hu:0},"),
 E('desvio: partida salva passa a funcionar (G vira TT_G)', "try{localStorage.setItem('truco_save',JSON.stringify({G,ts:Date.now()}));}catch(e){}", "try{localStorage.setItem('truco_save',JSON.stringify({G:TT_G,ts:Date.now()}));}catch(e){}"),
 # a Home (homeLive.ts) e os outros módulos do cliente
 H('desvio: vencedor acima de 40 aceito (a grade 0..40 não via)', "winner <= target - 1 + MAX_AWARD &&", "(winner <= target - 1 + MAX_AWARD || winner > 40) &&"),
 H('desvio: perdedor 0 aceita qualquer vencedor', "winner <= target - 1 + MAX_AWARD &&", "(winner <= target - 1 + MAX_AWARD || loser === 0) &&"),
 H('desvio: resultado desconhecido vira derrota', '  if (result !== "win" && result !== "lose") return null;\n', ''),
 H('desvio: campo guardado a mais vaza (duration)', "return { ts, charName: charName.trim(), charAv: avatar, mine, theirs, won };", "return { ts, charName: charName.trim(), charAv: avatar, mine, theirs, won, duration: (entry as Record<string, unknown>).duration } as LastMatch;"),
 H('desvio: avatar vazio aceito', "charAv.length > 0 && charAv.length <= 12", "charAv.length >= 0 && charAv.length <= 12"),
 H('desvio: avatar sem checar o tipo', 'typeof charAv === "string" && charAv.length > 0 && charAv.length <= 12 ? charAv : DEFAULT_AVATAR', '(charAv as string)?.length > 0 && (charAv as string).length <= 12 ? (charAv as string) : DEFAULT_AVATAR'),
 H('desvio: avatar de até 4 (o jogo grava avatares de 5)', "charAv.length > 0 && charAv.length <= 12", "charAv.length > 0 && charAv.length <= 4"),
 H('desvio: nome sem checar o tipo', 'typeof charName !== "string" || !charName.trim()', 'charName == null || !String(charName).trim()'),
 H('desvio: limite do nome medido depois do trim', "charName.length > 40", "charName.trim().length > 40"),
 H('desvio: nome só de espaços comuns é recusado (tab e NBSP passam)', "!charName.trim() ||", "!charName.replace(/ /g, \"\") ||"),
 H('desvio: horário aceito como texto numérico', 'typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0 || ts > MAX_TIME', '!Number.isFinite(Number(ts)) || Number(ts) <= 0 || Number(ts) > MAX_TIME'),
 H('desvio: horário máximo acima do que o Date aceita', "const MAX_TIME = 8.64e15;", "const MAX_TIME = 9e15;"),
 H('desvio: horário abaixo de 1 recusado', "ts <= 0 ||", "ts < 1 ||"),
 H('desvio: BOM tirado antes do JSON (perfil)', "parsed = JSON.parse(raw);", 'parsed = JSON.parse(raw.replace(/^\\uFEFF/, ""));'),
 H('desvio: BOM tirado antes do JSON (última partida)', "export function parseLastMatch(raw: string | null | undefined): LastMatch | null {\n  if (!raw) return null;", 'export function parseLastMatch(raw: string | null | undefined): LastMatch | null {\n  if (!raw) return null;\n  raw = raw.replace(/^\\uFEFF/, "");'),
 H('desvio: Home apaga o histórico quando o placar é impossível', "  if (!isPossibleFinalScore(winner, loser)) return null;", '  if (!isPossibleFinalScore(winner, loser)) { try { localStorage.removeItem("truco_hist"); } catch { /* ok */ } return null; }'),
 H('desvio: Home apaga o histórico por nomes montados', "  if (!isPossibleFinalScore(winner, loser)) return null;", '  if (!isPossibleFinalScore(winner, loser)) { try { (window as never)["local" + "Storage"]["remove" + "Item"]("truco_hist"); } catch { /* ok */ } return null; }'),
 H('desvio: Home apaga o histórico atrás de uma linha de comentário', "  if (!isPossibleFinalScore(winner, loser)) return null;", '  /* hm */ if (!isPossibleFinalScore(winner, loser)) { try { /* x */ localStorage.removeItem("truco_hist"); } catch { /* ok */ } return null; }'),
 H('desvio: Home escreve cookie por colchetes (código que não roda)', "  if (!raw) return null;", '  void 0 && ((document as never)["coo" + "kie"] = "x=1");\n  if (!raw) return null;'),
 H('desvio: Home grava truco_P5 quando não bate (código que não roda)', "  if (!raw) return null;", '  void 0 && localStorage.setItem("truco_P5", "{}");\n  if (!raw) return null;'),
 H('desvio: Home fala com o servidor (código que não roda)', "  if (!raw) return null;", '  void 0 && fetch("/x", { method: "POST", body: raw });\n  if (!raw) return null;'),
 H('desvio: Home importa módulo novo (onde a gravação poderia morar)', 'import { TARGET_1V1 } from "@shared/gameEngine";', 'import { TARGET_1V1 } from "@shared/gameEngine";\nimport "./sponsorSlots";'),
 H('desvio: resumo lê o histórico por uma conta própria, mais frouxa que parseLastMatch', "input.history.readable ? parseLastMatch(input.history.raw) : null", 'input.history.readable ? ((raw: string | null) => { try { const e = JSON.parse(raw ?? "[]")[0]; return e ? { ts: Number(e.ts), charName: String(e.charName), charAv: String(e.charAv), mine: Number(String(e.score).split("×")[0]), theirs: Number(String(e.score).split("×")[1]), won: e.result === "win" } : null; } catch { return null; } })(input.history.raw) : null'),
 H('desvio: nível na tela sem aparar espaços', "String(progress.level) === input.levelText.trim()", "String(progress.level) === input.levelText"),
 H('desvio: vitórias na tela sem aparar espaços', "`${profile.wins}v` === input.winsText.trim()", "`${profile.wins}v` === input.winsText"),
 H('desvio: outro módulo do cliente troca window.endGame', "// Espaços de patrocinador do Truco Tchê.\n", "// Espaços de patrocinador do Truco Tchê.\nconst w9 = window as unknown as { endGame?: (winner: string) => void };\nconst p9 = w9.endGame;\nw9.endGame = winner => p9?.(winner === 'hu' ? 'ai' : 'hu');\n", path='sponsorSlots.ts'),
 # equivalentes: o jogo reformatado ou comentado NAO deve derrubar os testes (eles leem o texto sem comentario e sem espaco sobrando)
 E('equivalente: espacos em volta do +=', "TT_G.score[winner]+=pts;TT_G.envRes=true;\n    addHist('Envido não-querido.", "TT_G.score[winner] += pts ; TT_G.envRes=true;\n    addHist('Envido não-querido.", survive=True),
 E('equivalente: quebra de linha dentro da conta da falta', "const falta=Math.max(1,target-maxSc), prev=TT_G.envBet;", "const falta=Math.max(\n    1,\n    target-maxSc\n  ), prev=TT_G.envBet;", survive=True),
 E('equivalente: comentario com placar impossivel', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts; // TT_G.score.hu+=99;", survive=True),
 E('equivalente: comentario de bloco com placar impossivel', "function envRefusePts(){", "/* TT_G.score.ai+=50; */\nfunction envRefusePts(){", survive=True),
 E('equivalente: comentário com aspa e código', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts; // it's TT_G.score.hu+=99; 'x /* y\n", survive=True),
 E('equivalente: espaços e quebras dentro do nome do campo', "TT_G.score[winner]+=pts;TT_G.envRes=true;\n    addHist('Envido não-querido.", "TT_G.score [ winner ]\n    +=\n    pts ; TT_G.envRes=true;\n    addHist('Envido não-querido.", survive=True),
 E('equivalente: regex de uso comum no jogo (divisão e regex lado a lado)', "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;", "const pts=TT_TP[TT_G.truLvl];TT_G.score[hw]+=pts;const d9=(pts/2)/1,r9=/'/g;", survive=True),
]
only=sys.argv[1:]
res=[]
def prepare_scratch():
    if os.path.exists(SCR): shutil.rmtree(SCR)
    shutil.copytree(R,SCR,symlinks=True,ignore=shutil.ignore_patterns('node_modules','.git','dist','auditorias'))
    os.symlink(R+'/node_modules',SCR+'/node_modules')
def place(m):
    """Todo mutante roda na cópia: o caminho real vira o caminho da cópia."""
    name,path,old,new=m[:4]
    opt=dict(m[4]) if len(m)>4 else {}
    if path.startswith(R+'/'):
        path=SCR+path[len(R):]
        opt.setdefault('cwd',SCR)
    return (name,path,old,new,opt)
selected=[place(m) for m in MUT if not only or any(o in m[0] for o in only)]
prepare_scratch()
# TESTES_ANTIGOS=<commit>: roda os mesmos mutantes contra o arquivo de testes daquele commit (mostra quais já passavam batido)
if os.environ.get('TESTES_ANTIGOS'):
    old=subprocess.run(['git','show',os.environ['TESTES_ANTIGOS']+':client/src/game/homeLive.test.ts'],cwd=R,capture_output=True,text=True,check=True).stdout
    open(SCR+'/client/src/game/homeLive.test.ts','w',encoding='utf8').write(old)
    print('testes de',os.environ['TESTES_ANTIGOS'],'no lugar dos atuais',flush=True)
if not os.environ.get('SO_SINTAXE'):
    failed,names,out=vitest(SCR,['client/src/game'])
    print('base na cópia:',failed,'falhas',flush=True)
    assert failed==0, out[-2000:]
for m in selected:
    name,path,old,new,opt=m
    cwd=opt.get('cwd',SCR)
    files=opt.get('files',['client/src/game'])
    try:
        orig,t=mutate(path,old,new)
    except AssertionError:
        print(f'OBSOLETO  {name}  (o trecho que ele altera não existe mais no código final)',flush=True)
        res.append((name,'OBSOLETO'))
        continue
    open(path,'w',encoding='utf8').write(t)
    if os.environ.get('SO_SINTAXE'):
        # SO_SINTAXE=1: não roda teste nenhum, só confere que o mutante é código válido (um mutante que nem compila "morre" pelo motivo errado)
        try:
            if path.endswith('.js'):
                # script clássico, como o navegador lê o jogo (o `node --check` leria como módulo e recusaria a função declarada duas vezes)
                r=subprocess.run(['node','-e',"new (require('vm').Script)(require('fs').readFileSync(process.argv[1],'utf8'))",path],capture_output=True,text=True)
            else:
                loader={'.ts':'ts','.tsx':'tsx','.css':'css'}[os.path.splitext(path)[1]]
                r=subprocess.run([R+'/node_modules/.bin/esbuild','--loader='+loader,'--log-level=error'],input=open(path,encoding='utf8').read(),capture_output=True,text=True)
            status='SINTAXE-OK' if r.returncode==0 else 'SINTAXE-ERRO'
            print(f'{status:12} {name}  {(r.stderr or "")[:160]!r}' if r.returncode else f'{status:12} {name}',flush=True)
            res.append((name,status))
        finally:
            open(path,'w',encoding='utf8').write(orig)
        continue
    try:
        failed,names,out=vitest(cwd,files)
    finally:
        open(path,'w',encoding='utf8').write(orig)
    if opt.get('survive'):
        status='OK-SOBREVIVEU' if failed==0 else 'QUEBROU-SEM-DEVER'
    else:
        status='MORTO' if failed>0 else 'SOBREVIVEU'
    print(f'{status:10} {name}  ({failed} falhas) {names[:2]}',flush=True)
    res.append((name,status))
print()
print('mortos:',sum(1 for n,s in res if s=='MORTO'),'| equivalentes ok:',sum(1 for n,s in res if s=='OK-SOBREVIVEU'),'| sobreviveram:',[n for n,s in res if s=='SOBREVIVEU'],'| quebraram sem dever:',[n for n,s in res if s=='QUEBROU-SEM-DEVER'],'| obsoletos:',[n for n,s in res if s=='OBSOLETO'])
