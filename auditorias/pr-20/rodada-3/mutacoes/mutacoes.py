"""Mutação: cada linha troca um trecho do código/CSS por uma versão errada, roda a suíte de client/src/game e confere que algum teste falha.
O arquivo é restaurado depois de cada tentativa. Rodada 3: a lista da rodada 2 (49) mais os mutantes do placar possível (prefixo "placar:"). Uso: REPO=<repositório> python3 mutacoes.py [filtro de nome]"""
import subprocess, shutil, json, sys, os, re
R=os.environ.get('REPO', os.getcwd())
G=R+'/client/src/game/'
env=dict(os.environ, VAPID_PUBLIC_KEY='A'*60)
def vitest():
    r=subprocess.run(['npx','vitest','run','client/src/game'],cwd=R,env=env,capture_output=True,text=True,timeout=300)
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
 # ── Rodada 3: placar possível (parseLastMatch / isPossibleFinalScore) ──
 ('placar: loser max 15', G+'homeLive.ts','export const LOSER_MAX = TARGET_VARIANT_15 - 1;','export const LOSER_MAX = TARGET_VARIANT_15;'),
 ('placar: loser max 13', G+'homeLive.ts','export const LOSER_MAX = TARGET_VARIANT_15 - 1;','export const LOSER_MAX = TARGET_VARIANT_15 - 2;'),
 ('placar: winner max +1', G+'homeLive.ts','export const WINNER_MAX = LOSER_MAX + MAX_AWARD;','export const WINNER_MAX = LOSER_MAX + MAX_AWARD + 1;'),
 ('placar: winner max -1', G+'homeLive.ts','export const WINNER_MAX = LOSER_MAX + MAX_AWARD;','export const WINNER_MAX = LOSER_MAX + MAX_AWARD - 1;'),
 ('placar: max award 5', G+'homeLive.ts','const MAX_AWARD = 6;','const MAX_AWARD = 5;'),
 ('placar: max award 7', G+'homeLive.ts','const MAX_AWARD = 6;','const MAX_AWARD = 7;'),
 ('placar: variant 16', G+'homeLive.ts','const TARGET_VARIANT_15 = 15;','const TARGET_VARIANT_15 = 16;'),
 ('placar: variant 14', G+'homeLive.ts','const TARGET_VARIANT_15 = 15;','const TARGET_VARIANT_15 = 14;'),
 ('placar: winner >= target -> >', G+'homeLive.ts','winner >= TARGET_1V1 &&','winner > TARGET_1V1 &&'),
 ('placar: winner >= target removed', G+'homeLive.ts','    winner >= TARGET_1V1 &&\n',''),
 ('placar: winner > loser -> >=', G+'homeLive.ts','    winner > loser\n','    winner >= loser\n'),
 ('placar: winner > loser removed', G+'homeLive.ts','    loser <= LOSER_MAX &&\n    winner > loser\n','    loser <= LOSER_MAX\n'),
 ('placar: loser >= 0 removed', G+'homeLive.ts','    loser >= 0 &&\n',''),
 ('placar: loser <= -> <', G+'homeLive.ts','loser <= LOSER_MAX &&','loser < LOSER_MAX &&'),
 ('placar: winner <= -> <', G+'homeLive.ts','winner <= WINNER_MAX &&','winner < WINNER_MAX &&'),
 ('placar: winner max removed', G+'homeLive.ts','    winner <= WINNER_MAX &&\n',''),
 ('placar: loser max removed', G+'homeLive.ts','    loser <= LOSER_MAX &&\n',''),
 ('placar: integer winner removed', G+'homeLive.ts','    Number.isInteger(winner) &&\n',''),
 ('placar: integer loser removed', G+'homeLive.ts','    Number.isInteger(loser) &&\n',''),
 ('placar: swapped args', G+'homeLive.ts','if (!isPossibleFinalScore(winner, loser)) return null;','if (!isPossibleFinalScore(loser, winner)) return null;'),
 ('placar: check disabled', G+'homeLive.ts','if (!isPossibleFinalScore(winner, loser)) return null;','if (false) return null;'),
 ('placar: rodada 2 rule restored', G+'homeLive.ts','if (!isPossibleFinalScore(winner, loser)) return null;','if (winner < TARGET_1V1 || winner <= loser) return null;'),
 ('placar: winner/loser picked by result inverted', G+'homeLive.ts','const winner = won ? mine : theirs;','const winner = won ? theirs : mine;'),
]
only=sys.argv[1:]
res=[]
for name,path,old,new in MUT:
    if only and not any(o in name for o in only): continue
    try:
        orig,t=mutate(path,old,new)
    except AssertionError:
        print(f'OBSOLETO  {name}  (o trecho que ele altera não existe mais no código final)',flush=True)
        res.append((name,'OBSOLETO'))
        continue
    open(path,'w',encoding='utf8').write(t)
    try:
        failed,names,out=vitest()
    finally:
        open(path,'w',encoding='utf8').write(orig)
    status='MORTO' if failed>0 else 'SOBREVIVEU'
    print(f'{status:10} {name}  ({failed} falhas) {names[:2]}',flush=True)
    res.append((name,status))
print()
print('mortos:',sum(1 for n,s in res if s=='MORTO'),'| sobreviveram:',[n for n,s in res if s=='SOBREVIVEU'],'| obsoletos:',[n for n,s in res if s=='OBSOLETO'])
