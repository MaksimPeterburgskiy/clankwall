export const styles = /* css */ `
:host {
  all: initial;
  color-scheme: light dark;
  --fg: light-dark(#151a20,#f0f2f5);
  --quiet: light-dark(#57606b,#a3abb5);
  --base: light-dark(#fff,#181b20);
  --rule: light-dark(#e3e6e8,#32363c);
  --tint: light-dark(#f2f4f5,#272c32);
  --green: light-dark(#08784f,#68dfaa);
  --strong: light-dark(#182026,#f2f5f6);
  --on: light-dark(#fff,#171b20);
  font: 14px/1.4 system-ui,-apple-system,sans-serif;
  color: var(--fg);
  font-variant-numeric: tabular-nums;
}
* { box-sizing: border-box }
[hidden] { display: none!important }
.line,.top,button,.state,.stats,.choice,summary { display: flex; align-items: center }
.window { border: 1px solid var(--rule); border-radius: 18px; background: var(--base); box-shadow: 0 10px 32px #10191829,0 2px 5px #10191812; overflow: auto; overscroll-behavior: contain; max-height: calc(100dvh - 74px) }
button { border: 0; gap: 6px; cursor: pointer; justify-content: center; border-radius: 9px; background: var(--tint); color: inherit; font: 560 13px/1.2 system-ui; padding: 0 12px; min-height: 34px; white-space: nowrap }
button:hover,summary:hover { filter: brightness(.93); background: var(--rule) }
button:disabled { cursor: default; color: var(--quiet) }
:focus-visible { outline: 2px solid var(--green); outline-offset:-2px }
svg { height: 17px; width: 17px; flex: none; stroke-width: 1.8 }
.top { gap: 8px; padding: 12px 10px 12px 17px; border-bottom: 1px solid var(--rule) }
.top>svg { width: 23px; height: 23px; color: var(--green) }
.name { font-size: 16px; letter-spacing:-.035em; font-weight: 660 }
.state { font-size: 12px; gap: 5px; margin-left: auto; color: var(--green); font-weight: 550 }
.state:before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: currentColor }
.still { color: var(--quiet) }
.plain { width: 33px; padding: 0; background: transparent; color: var(--quiet) }
.plain svg { width: 19px; height: 19px }
.block { padding: 18px }
.stats { gap: 22px }
.stat { display: grid; gap: 2px; font-size: 12px; color: var(--quiet) }
.stat strong { color: var(--fg); font-weight: 610; letter-spacing:-.045em; font-size: 27px; line-height: 1.1 }
.stat+.stat { padding-left: 22px; border-left: 1px solid var(--rule) }
#pause { margin-left: auto }
.choice { margin-top: 15px; gap: 8px }
.primary { background: var(--strong); color: var(--on); flex: 1 }
.primary:hover { background: var(--strong); opacity: .87 }
.line { justify-content: space-between; gap: 8px; font-weight: 520; font-size: 13px }
.line+.line { margin-top: 17px }
.small { color: var(--quiet); font-size: 12px; font-weight: 400; margin-top: 3px; display: block }
.zone { border-top: 1px solid var(--rule); padding: 14px 18px 16px }
#refresh { width: auto; padding: 0 9px; min-height: 32px; font-size: 12px }
.toggle { cursor: pointer; position: relative }
.toggle input { appearance: none; border: none; background: var(--quiet); width: 34px; height: 20px; border-radius: 12px; margin: 0; cursor: pointer; flex: none }
.toggle input:checked { background: light-dark(#08784f,#46c793) }
.toggle input:before { content: ""; display: block; margin: 3px; width: 14px; height: 14px; border-radius: 50%; background: white; box-shadow: 0 1px 3px #0003 }
.toggle input:checked:before { transform: translateX(14px) }
.toggle input:focus-visible { outline-offset: 3px }
.bar { height: 5px; background: var(--rule); border-radius: 4px; overflow: hidden; margin-top: 7px }
.bar:after { display: block; content: ""; background: var(--green); width: var(--pct); height: 5px }
.info { padding-top: 14px; font-size: 13px; line-height: 1.5 }
.more { border-top: 1px solid var(--rule) }
summary { padding: 11px 18px; cursor: pointer; justify-content: space-between; font-size: 13px; font-weight: 520; list-style: none }
summary::-webkit-details-marker { display: none }
summary svg { color: var(--quiet) }
details[open] summary svg { transform: rotate(90deg) }
.extra { padding: 0 18px 14px; color: var(--quiet); font-size: 13px }
#confirmTitle { font-size: 16px; font-weight: 630; letter-spacing:-.02em }
#confirmCopy { margin-top: 6px; color: var(--quiet); font-size: 13px }
#progress { margin-top: 14px }
.anchor { position: fixed; z-index: 2147483647; bottom: 12px; left: 12px; width: min(394px,100vw - 24px); container-type:inline-size; pointer-events: none; text-align: left; direction: ltr }
.window,.fab { pointer-events: auto; overflow-wrap: anywhere }
.fab { margin-top: 9px; background: var(--base); border: 1px solid var(--rule); border-radius: 24px; box-shadow: 0 1px 6px #0002 }
.fab svg { color: var(--green) }
.fab .state { margin-left: 3px }
.row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center }
.extra button { color: var(--fg) }
.extra label { display: block; margin: 8px 0 }
textarea { resize: vertical; width: 100%; display: block; margin: 5px 0; font: inherit; background: var(--base); color: var(--fg); border: 1px solid var(--rule); border-radius: 8px; padding: 7px }
.extra button.danger,.warn { color: light-dark(#b12827,#ff9693) }
.events { max-height: 200px; overflow: auto }
.events div { border-top: 1px solid var(--rule); padding: 7px 0 }
.events div:first-child { border-top: 0 }
#feedback { padding: 9px 16px; font-size: 13px; position: sticky; bottom: 0; background: var(--tint) }
#issue { padding: 14px 18px; font-size: 13px }
#issue button { margin-top: 8px }
@container (max-width: 335px) {
  .stats { gap: 13px }
  .stat+.stat { padding-left: 13px }
  .name { font-size: 14px }
  .top { gap: 5px; padding-left: 12px }
  .block,.zone { padding: 14px }
  .stat strong { font-size: 23px }
  button { padding-inline: 8px }
  .top>svg { width: 19px }
  #refresh { padding: 0 6px }
  #refresh svg { display: none }
}
@media(prefers-reduced-motion: no-preference) {
  .toggle input:before { transition: transform 140ms }
  summary svg { transition: transform 140ms }
}
`;
