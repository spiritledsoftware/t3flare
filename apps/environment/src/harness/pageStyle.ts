// The Settings page's one stylesheet (ADR-0026), allowed by its SHA-256 hash in the CSP, so it is a constant: no
// interpolation, and no `style` attribute anywhere on the page (the CSP would refuse it).
//
// It echoes T3 Code's web client (SPI-1086) without importing it: t3's colour tokens (its zinc light theme and true-black
// dark theme), its radii (0.5rem controls, 0.75rem groups), its settings layout (a quiet sidebar, 16px semibold section
// titles over grouped, divided rows with 14px titles and 12px descriptions) and its system font stack. Light and dark
// follow `prefers-color-scheme`. The primary is t3flare's flare orange (pageBrand.ts's FLARE_FROM) on dark, and a deeper
// orange on light, where the flare's is under 3:1 on white; dark ink on either (white on them is too faint). The brand's
// colours repeat pageBrand.ts's FLARE_FROM and FLARE_TO, since this constant cannot import them.
export const STYLE = `:root{color-scheme:light dark;
--bg:#fcfcfc;--fg:#18181b;--card:#fff;--sidebar:#fafafa;--muted:#f4f4f5;--muted-fg:#71717a;--border:#e4e4e7;--row-border:#ececee;--input:#d4d4d8;
--hover:#f4f4f5;--selected:#fff;--primary:#EA580C;--primary-fg:#18181b;--primary-soft:color-mix(in oklab,var(--primary) 10%,transparent);--ring:var(--primary);
--ok:#047857;--ok-dot:#10b981;--ok-soft:color-mix(in oklab,#10b981 12%,transparent);
--err:#b91c1c;--err-dot:#ef4444;--err-soft:color-mix(in oklab,#ef4444 8%,transparent);--err-line:color-mix(in oklab,#ef4444 28%,transparent);
--warn:#b45309;--warn-dot:#f59e0b;--warn-soft:color-mix(in oklab,#f59e0b 10%,transparent);--warn-line:color-mix(in oklab,#f59e0b 32%,transparent);
--shadow:0 1px 2px rgb(0 0 0/5%);--radius:.5rem;--radius-lg:.75rem;
--sans:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;--mono:ui-monospace,"SF Mono","SFMono-Regular",Menlo,Consolas,"Liberation Mono",monospace;
--side-w:15rem;--content-w:50rem}
@media (prefers-color-scheme:dark){:root{
--bg:#000;--fg:#f5f5f5;--card:#121212;--sidebar:#0b0b0b;--muted:rgb(255 255 255/4%);--muted-fg:#a3a3a3;--border:rgb(255 255 255/9%);--row-border:rgb(255 255 255/6%);--input:rgb(255 255 255/14%);
--hover:rgb(255 255 255/5%);--selected:rgb(255 255 255/8%);--primary:#FF7A1A;--primary-soft:color-mix(in oklab,var(--primary) 18%,transparent);--ring:#FFB547;
--ok:#34d399;--ok-soft:color-mix(in oklab,#10b981 16%,transparent);--err:#f87171;--err-soft:color-mix(in oklab,#ef4444 13%,transparent);--err-line:color-mix(in oklab,#ef4444 34%,transparent);
--warn:#fbbf24;--warn-soft:color-mix(in oklab,#f59e0b 14%,transparent);--warn-line:color-mix(in oklab,#f59e0b 34%,transparent);--shadow:0 14px 32px -18px rgb(0 0 0/75%)}}
*,*::before,*::after{box-sizing:border-box}
[hidden]{display:none!important}
html{-webkit-text-size-adjust:100%;scroll-padding-top:1.5rem;accent-color:var(--primary)}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 var(--sans);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
::selection{background:color-mix(in oklab,var(--primary) 28%,transparent)}
h1,h2,h3,p,dl,dd,figure{margin:0}
h1,h2,h3{text-wrap:balance}
p{text-wrap:pretty}
a{color:inherit}
code,.mono{font-family:var(--mono);font-size:.8125rem}
svg.i{width:1rem;height:1rem;flex:none;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
.sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
.skip{position:absolute;left:.75rem;top:-3rem;z-index:20;padding:.5rem .75rem;border-radius:var(--radius);background:var(--card);border:1px solid var(--border);text-decoration:none}
.skip:focus{top:.75rem}
.shell{display:grid;grid-template-columns:var(--side-w) minmax(0,1fr);min-height:100vh;background:linear-gradient(to right,var(--sidebar) calc(var(--side-w) - 1px),var(--border) 0 var(--side-w),transparent 0)}
.side{position:sticky;top:0;height:100vh;overflow-y:auto;display:flex;flex-direction:column;gap:1.25rem;padding:1rem .75rem;background:var(--sidebar);border-right:1px solid var(--border)}
.brand{display:flex;align-items:center;gap:.625rem;padding:.25rem .5rem}
.brand-mark{display:grid;place-items:center;width:1.75rem;height:1.75rem;flex:none;border-radius:var(--radius);background:radial-gradient(60% 60% at 50% 50%,rgb(255 122 26/28%),transparent 70%),#000;box-shadow:inset 0 0 0 1px rgb(255 255 255/8%)}
.brand-mark svg.flare{width:1.25rem;height:1.25rem;filter:drop-shadow(0 0 3px rgb(255 140 40/75%))}
.brand strong{display:block;font-size:.9375rem;font-weight:600;line-height:1.25;letter-spacing:-.03em}
.brand div>span{display:block;font-size:.75rem;color:var(--muted-fg);line-height:1.25}
.wordmark-flare{background:linear-gradient(90deg,#FF7A1A,#FFB547);-webkit-background-clip:text;background-clip:text;color:transparent}
a.brand{align-self:flex-start;padding:0;color:inherit;text-decoration:none}
.nav{display:flex;flex-direction:column;gap:.875rem}
.nav-group{display:flex;flex-direction:column;gap:2px}
.nav-group-label{padding:0 .625rem .25rem;font-size:.6875rem;font-weight:550;letter-spacing:.04em;text-transform:uppercase;color:var(--muted-fg)}
.nav a{display:flex;align-items:center;gap:.625rem;min-height:2rem;padding:.375rem .625rem;border-radius:var(--radius);color:var(--fg);text-decoration:none;font-weight:450;transition:background-color .15s}
.nav a svg.i{color:var(--muted-fg)}
.nav a:hover{background:var(--hover)}
.nav a[aria-current]{background:var(--selected);box-shadow:var(--shadow),inset 0 0 0 1px var(--border);font-weight:550}
.nav a[aria-current] svg.i{color:var(--primary)}
.nav .count{margin-left:auto;font-size:.6875rem;color:var(--muted-fg);font-variant-numeric:tabular-nums}
.nav .count-alert{color:var(--warn);font-weight:600}
.nav .flag{margin-left:auto;width:.5rem;height:.5rem;border-radius:50%;background:var(--err-dot)}
.side-foot{margin-top:auto;padding:.5rem;font-size:.75rem;color:var(--muted-fg)}
.side-foot strong{color:var(--fg);font-weight:550;font-variant-numeric:tabular-nums}
main{min-width:0;padding:2.5rem 2rem 4rem}
.content{max-width:var(--content-w);margin:0 auto;display:flex;flex-direction:column;gap:2.5rem}
.page-head{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:.75rem 1.5rem}
.page-head h1{font-size:1.25rem;font-weight:600;letter-spacing:-.01em}
.page-head p{margin-top:.25rem;color:var(--muted-fg);max-width:36rem}
.chip{display:inline-flex;align-items:center;gap:.375rem;height:1.5rem;padding:0 .5rem;border-radius:999px;border:1px solid var(--border);background:var(--card);font-size:.75rem;color:var(--muted-fg);white-space:nowrap;font-variant-numeric:tabular-nums}
.chip strong{color:var(--fg);font-weight:550}
section{display:flex;flex-direction:column;gap:.625rem;scroll-margin-top:1.5rem}
.section-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem 1rem;padding:0 .25rem}
.section-head h1{display:flex;align-items:center;gap:.5rem;font-size:1.25rem;font-weight:600;letter-spacing:-.01em;min-height:1.75rem}
.section-head h1 svg.i{width:1.125rem;height:1.125rem;color:var(--muted-fg)}
.section-head h2{display:flex;align-items:center;gap:.5rem;font-size:1rem;font-weight:600;min-height:1.75rem}
.section-head h2 svg.i{color:var(--muted-fg)}
.section-desc{padding:0 .25rem;margin-top:-.25rem;font-size:.75rem;color:var(--muted-fg);max-width:42rem}
.sub-head{padding:.5rem .25rem 0;font-size:.75rem;font-weight:550;color:var(--muted-fg)}
.group{border:1px solid var(--border);border-radius:var(--radius-lg);background:var(--card);box-shadow:var(--shadow);min-width:0}
.group>*+*{border-top:1px solid var(--row-border)}
.row{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:.75rem 2rem;padding:.875rem 1rem}
.row-title{display:flex;flex-wrap:wrap;align-items:center;gap:.25rem .5rem;min-height:1.25rem}
.row-title h3{font-size:.875rem;font-weight:550}
.ident{font-family:var(--mono);font-size:.6875rem;color:var(--muted-fg)}
.desc{margin-top:.125rem;font-size:.75rem;line-height:1.5;color:var(--muted-fg);max-width:40rem}
.row-control{display:flex;align-items:center;justify-content:flex-end;gap:.5rem}
.row-extra{grid-column:1/-1;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.75rem 2rem;align-items:start;padding-top:.25rem}
.fields{display:flex;flex-direction:column;gap:.875rem;max-width:30rem}
.fields.list{max-width:44rem}
/* A file's own row: the settings that join it sit under its text area, so a contextual one appearing as it is typed in
   never narrows it; its hint keeps a readable measure. */
.row-extra>.fields.joined{grid-column:1/-1}
.fields.list .hint{max-width:75ch}
.test-build{grid-column:1/-1;border:1px solid var(--border);border-radius:var(--radius);background:var(--card)}
.test-build .test-build-hint{margin-top:.375rem}
.test-build .test-build-stale{margin-top:.375rem;color:var(--warn)}
.test-build .test-build-follow{margin-top:.375rem}
.test-build>details>summary{flex-wrap:wrap;row-gap:0}
.test-build-head{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;gap:.5rem 1rem;padding:.625rem .75rem}
.test-build h4{margin:0;font-size:.8125rem;font-weight:550}
.test-build>details{border-top:1px solid var(--row-border)}
.test-build>details>pre{margin:0 .75rem .75rem}
.variables{display:flex;flex-direction:column;gap:.5rem}
.variables:empty{display:none}
.variable{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,3fr) auto auto;grid-template-areas:"name value secret remove" "note note note note";gap:.5rem;align-items:start}
.variable [data-variable-name]{grid-area:name;font-family:var(--mono)}
.variable textarea{grid-area:value;min-height:2.25rem;height:2.25rem;padding:.4375rem .625rem;font-family:var(--mono)}
.variable.is-secret textarea{-webkit-text-security:disc}
.variable-secret{grid-area:secret;display:inline-flex;align-items:center;gap:.375rem;min-height:2.25rem;font-size:.75rem;white-space:nowrap}
.variable [data-variable-remove]{grid-area:remove}
.variable-note{grid-area:note;font-size:.75rem;color:var(--muted-fg);margin-top:-.25rem}
.variable-note[hidden]{display:none}
.variable-unreadable{color:var(--err)}
.redirect-uris-body{display:flex;flex-direction:column;align-items:stretch;gap:.75rem}
.redirect-uris-callout{margin:0}
.redirect-uris-callout[hidden]{display:none}
.redirect-uris-callout .callout-actions{margin-top:.5rem;display:flex;flex-wrap:wrap;gap:.5rem}
.redirect-uris{display:flex;flex-direction:column;gap:.5rem;max-width:none}
.redirect-uri-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.5rem;align-items:start}
.redirect-uri-row textarea{width:100%;min-height:2.25rem;padding:.4375rem .625rem;font-family:var(--mono);font-size:.8125rem;line-height:1.4;resize:none;overflow:hidden;overflow-wrap:anywhere;word-break:break-all;field-sizing:content}
.redirect-uri-row [data-redirect-uri-remove]{height:2.25rem;min-width:2.25rem}
.redirect-uri-actions{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
[data-redirect-uris-form]>.card-foot{border-top:1px solid var(--row-border)}
[data-redirect-uris-form] button[data-redirect-uri-save]:not(:disabled){border-color:var(--primary);background:var(--primary);color:var(--primary-fg)}
[data-redirect-uris-form] button[data-redirect-uri-save]:not(:disabled):hover{background:color-mix(in oklab,var(--primary) 88%,var(--fg))}
@media (max-width:640px),(pointer:coarse){.redirect-uri-row textarea{min-height:2.75rem;font-size:1rem;padding:.5rem .625rem}.redirect-uri-row [data-redirect-uri-remove]{min-height:2.75rem;min-width:2.75rem;height:auto}}
.row>.save{grid-column:1/-1;justify-content:flex-end}
/* A row's Save follows its last field, so a long form's Save is where its editing ends (SPI-1321). */
.save{display:flex;align-items:center;gap:.75rem;align-self:end}
.state{display:inline-flex;align-items:center;gap:.375rem;font-size:.75rem;color:var(--muted-fg);white-space:nowrap}
.state svg.i{width:.875rem;height:.875rem}
.core .row{padding:.625rem 1rem}
.field{display:flex;flex-direction:column;gap:.375rem;min-width:0}
.field>label,.field>.label,fieldset>legend{font-size:.8125rem;font-weight:550}
.field .hint{font-size:.75rem;color:var(--muted-fg)}
.inline-field{display:flex;align-items:center;gap:.625rem;flex-wrap:wrap}
.inline-field label{font-size:.8125rem;font-weight:500}
.sign-in-terms{flex-wrap:nowrap;align-items:flex-start}
.sign-in-terms input{margin-top:.1875rem;flex:none}
.sign-in-terms label{font-weight:400}
input[type=text],input[type=url],input[type=password],input[type=number],select{height:2.25rem;padding:0 .625rem;border:1px solid var(--input);border-radius:var(--radius);background:var(--card);color:var(--fg);font:inherit;font-size:.875rem;transition:border-color .15s,box-shadow .15s}
input[type=number]{width:7.5rem;font-variant-numeric:tabular-nums}
textarea{min-height:5rem;width:100%;padding:.5rem .625rem;border:1px solid var(--input);border-radius:var(--radius);background:var(--card);color:var(--fg);font:inherit;font-size:.875rem;resize:vertical}
textarea.file{font-family:var(--mono);font-size:.8125rem;line-height:1.5;white-space:pre;overflow-wrap:normal;overflow-x:auto;tab-size:2}
.field input[type=text]{width:100%}
select{padding-right:2rem;appearance:none;background-image:linear-gradient(45deg,transparent 50%,var(--muted-fg) 50%),linear-gradient(135deg,var(--muted-fg) 50%,transparent 50%);background-position:calc(100% - 15px) 52%,calc(100% - 10px) 52%;background-size:5px 5px;background-repeat:no-repeat;min-width:10rem}
input::placeholder{color:var(--muted-fg)}
input:hover,select:hover,textarea:hover{border-color:color-mix(in oklab,var(--input) 60%,var(--muted-fg))}
input:focus-visible,select:focus-visible,textarea:focus-visible{outline:none;border-color:var(--ring);box-shadow:0 0 0 3px color-mix(in oklab,var(--ring) 28%,transparent)}
input:user-invalid{border-color:var(--err)}
input:disabled,select:disabled,textarea:disabled{opacity:.64;cursor:not-allowed}
.btn{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:.375rem;height:2rem;padding:0 .75rem;border:1px solid var(--input);border-radius:var(--radius);background:var(--card);color:var(--fg);font:inherit;font-size:.8125rem;font-weight:500;white-space:nowrap;cursor:pointer;text-decoration:none;box-shadow:0 1px 1px rgb(0 0 0/4%);transition:background-color .15s,border-color .15s,color .15s,transform .1s}
.btn:hover{background:var(--hover)}
.btn:active{transform:scale(.97)}
.btn:disabled{opacity:.64;cursor:not-allowed;transform:none}
.btn svg.i{width:.875rem;height:.875rem}
.btn-primary{background:var(--primary);border-color:var(--primary);color:var(--primary-fg);box-shadow:inset 0 1px rgb(255 255 255/16%),0 1px 2px color-mix(in oklab,var(--primary) 24%,transparent)}
.btn-primary:hover{background:color-mix(in oklab,var(--primary) 90%,var(--bg))}
.btn-ghost{border-color:transparent;background:transparent;box-shadow:none;color:var(--muted-fg)}
.btn-ghost:hover{background:var(--hover);color:var(--fg)}
.btn-danger{border-color:transparent;background:transparent;box-shadow:none;color:var(--muted-fg)}
.btn-danger:hover{background:var(--err-soft);color:var(--err)}
.btn-sm{height:1.75rem;padding:0 .5rem;font-size:.75rem}
.audit-more{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem;padding:.75rem 1rem}
@media (pointer:coarse){.audit-more .btn{min-height:2.75rem}}
select.sel-sm{height:1.75rem;min-width:0;padding:0 1.5rem 0 .5rem;font-size:.75rem}
label.exposure{display:inline-flex;align-items:center;gap:.5rem;font-size:.75rem;color:var(--muted-fg)}
.btn[aria-busy=true]{color:transparent}
.btn[aria-busy=true]::after{content:"";position:absolute;inset:0;margin:auto;width:.875rem;height:.875rem;border-radius:50%;border:2px solid var(--muted-fg);border-right-color:transparent;animation:spin .7s linear infinite}
.btn-primary[aria-busy=true]::after{border-color:var(--primary-fg);border-right-color:transparent}
@keyframes spin{to{transform:rotate(1turn)}}
.switch{position:relative;display:inline-flex;align-items:center;flex:none;width:2.25rem;height:1.25rem;padding:2px;border:0;border-radius:999px;background:var(--input);cursor:pointer;transition:background-color .2s}
.switch::before{content:"";width:1rem;height:1rem;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgb(0 0 0/20%);transition:transform .2s cubic-bezier(.32,.72,0,1)}
.switch:is([aria-checked=true],:checked){background:var(--primary)}
.switch:is([aria-checked=true],:checked)::before{transform:translateX(1rem)}
input.switch{appearance:none;margin:0}
.server-access{display:inline-flex;flex:none;gap:.25rem}
.switch:disabled,.switch[aria-busy=true]{opacity:.64;cursor:progress}
.pill{display:inline-flex;align-items:center;gap:.375rem;height:1.375rem;padding:0 .5rem;border-radius:999px;font-size:.6875rem;font-weight:550;white-space:nowrap;background:var(--muted);color:var(--muted-fg)}
.pill::before{content:"";width:.375rem;height:.375rem;border-radius:50%;background:currentColor}
.pill-ok{background:var(--ok-soft);color:var(--ok)}
.pill-err{background:var(--err-soft);color:var(--err)}
.pill-warn{background:var(--warn-soft);color:var(--warn)}
.pill-plain::before{display:none}
.tools-wide{grid-column:1/-1}
.presets,.head-actions{display:flex;align-items:center;gap:.375rem;flex-wrap:wrap}.presets>span{font-size:.75rem;color:var(--muted-fg)}
.tag{display:inline-flex;align-items:center;height:1.25rem;padding:0 .375rem;border-radius:.3125rem;border:1px solid var(--border);font-size:.6875rem;font-weight:500;color:var(--muted-fg);white-space:nowrap}
.tag-read{color:var(--ok);border-color:color-mix(in oklab,var(--ok-dot) 30%,transparent);background:var(--ok-soft)}
.tag-write{color:var(--warn);border-color:var(--warn-line);background:var(--warn-soft)}
.stack{display:flex;flex-direction:column;gap:.75rem}
.env-cards{gap:1rem}
.card-head{grid-template-columns:minmax(0,1fr);padding:.875rem 1rem}
.card-head h2{font-size:.9375rem;font-weight:600}
.card-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:.5rem .75rem;padding:.625rem 1rem;background:var(--muted);border-bottom-left-radius:var(--radius-lg);border-bottom-right-radius:var(--radius-lg)}
.card-foot .save-note{margin-right:auto}
.card-foot-actions{display:flex;align-items:center;gap:.5rem}
form[data-environment] button[data-save]:not(:disabled){background:var(--primary);border-color:var(--primary);color:var(--primary-fg);box-shadow:inset 0 1px rgb(255 255 255/16%),0 1px 2px color-mix(in oklab,var(--primary) 24%,transparent)}
form[data-environment] button[data-save]:not(:disabled):hover{background:color-mix(in oklab,var(--primary) 90%,var(--bg))}
.server-head{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.75rem 1rem;align-items:start;padding:1rem}
.server-name{display:flex;flex-wrap:wrap;align-items:center;gap:.375rem .5rem}
.server-name h3{font-size:.9375rem;font-weight:600}
.server-url{margin-top:.25rem;font-family:var(--mono);font-size:.75rem;color:var(--muted-fg);overflow-wrap:anywhere}
.facts{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:.375rem 1.25rem;font-size:.75rem;color:var(--muted-fg)}
.facts>div{display:flex;align-items:center;gap:.375rem}
.facts dt{font-weight:400}
.facts dd{color:var(--fg);font-variant-numeric:tabular-nums}
.facts dd .ident,.facts dd code{font-size:inherit}
.callout{display:flex;gap:.625rem;align-items:flex-start;margin:0 1rem 1rem;padding:.625rem .75rem;border-radius:var(--radius);border:1px solid var(--err-line);background:var(--err-soft);font-size:.8125rem}
.callout svg.i{margin-top:.125rem;color:var(--err)}
.callout strong{display:block;font-weight:550}
.callout p,.callout li{color:var(--fg);overflow-wrap:anywhere;max-width:65ch}
.callout .mono{font-size:.75rem}
.callout-warn{border-color:var(--warn-line);background:var(--warn-soft)}
.callout-warn svg.i{color:var(--warn)}
.callout ul{margin:.25rem 0 0;padding-left:1rem}
.server-actions{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem;padding:.625rem 1rem}
.server-actions .spacer{flex:1}
.test-result{display:flex;align-items:center;gap:.375rem;font-size:.75rem;color:var(--muted-fg)}
.test-result:empty{display:none}
.test-result[data-tone=ok]{color:var(--ok)}
.test-result[data-tone=err]{color:var(--err)}
:is(details.tools,details.advanced)>summary{display:flex;align-items:center;gap:.5rem;padding:.625rem 1rem;cursor:pointer;list-style:none;font-size:.8125rem;font-weight:550}
:is(details.tools,details.advanced)>summary::-webkit-details-marker{display:none}
:is(details.tools,details.advanced)>summary svg.i{color:var(--muted-fg);transition:transform .15s}
:is(details.tools,details.advanced)[open]>summary svg.i{transform:rotate(90deg)}
:is(details.tools,details.advanced)>summary span{font-weight:400;color:var(--muted-fg)}
:is(details.tools,details.advanced)>summary:hover{background:var(--hover)}
details.advanced[open]>summary{border-bottom:1px solid var(--row-border)}
.advanced-body>.row+.row{border-top:1px solid var(--row-border)}
.row-extra>details.advanced{grid-column:1/-1;border-top:1px solid var(--row-border)}
.row-extra details.advanced>summary{padding:.5rem 0}
.row-extra details.advanced[open]>summary{border-bottom:0}
.row-extra .advanced-body{padding:.25rem 0 .5rem}
.row-extra>details.advanced~.save{grid-column:1/-1;justify-content:flex-end}
.advanced-body>.save{justify-content:flex-end}
/* An off tools row's note spans the row, so the settings after it keep their places. */
.row-extra>.off-note{grid-column:1/-1}
.empty-tools{padding:.75rem 1rem;font-size:.75rem;color:var(--muted-fg)}
.server-limits{display:grid;gap:1rem;padding:.25rem 1rem 1rem}
.server-limits>.desc{margin:0}
.server-limits>.limits-note{color:var(--fg)}
.limit-group{display:grid;gap:.75rem;border:0;border-top:1px solid var(--border);padding:.875rem 0 0;margin:0;min-width:0}
.limit-group>legend{float:left;width:100%;padding:0;font-size:.8125rem;font-weight:550}
.limit-group>.fields{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(15rem,100%),1fr));gap:1rem 1.5rem;max-width:none}
.server-limits>.save{justify-content:flex-end}
.table-wrap{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:.8125rem}
th{padding:.5rem 1rem;text-align:left;font-size:.6875rem;font-weight:550;color:var(--muted-fg);background:var(--muted);border-bottom:1px solid var(--row-border);white-space:nowrap}
td{padding:.5rem 1rem;border-bottom:1px solid var(--row-border);vertical-align:top}
tr:last-child>td{border-bottom:0}
tbody tr:hover>td{background:color-mix(in oklab,var(--hover) 60%,transparent)}
td.num,.num{font-variant-numeric:tabular-nums}
tr[aria-current]>td{background:color-mix(in oklab,var(--hover) 60%,transparent);font-weight:550}
td .src{display:block;margin-top:.125rem;font-size:.6875rem;color:var(--muted-fg)}
td.actions{text-align:right;white-space:nowrap}
.change{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;font-size:.6875rem;color:var(--muted-fg);overflow-wrap:anywhere;max-width:22rem}
.when{white-space:nowrap;color:var(--muted-fg);font-variant-numeric:tabular-nums}
.who{white-space:nowrap}
table.audit td.target>div,table.audit .who{white-space:normal;overflow-wrap:anywhere}
.table-wrap:has(>table.audit){container-type:inline-size}
/* The audit table (SPI-1380) follows its card's width, not the viewport's. From 48rem its rows share five columns, with
Change on a line of its own: the five need about 46.6rem, measured in Chrome at 1440px (When 142.8px, Who 163.1px,
Settings 107.6px, Action 157.2px for extension.change, Target's 128px floor) with Action widened to the longest action,
endpoint.sign-in.start, at extension.change's 7.8px a character. Narrower, it is stacked: the rules below repeat
table.stacked's at 640px, which CSS cannot share, since those sit in a media query and these in a container query. Its
grid labels are silent, as the hidden header names the column; its stacked ones are read, as there the header is gone. */
@container (width>48rem){
table.audit{position:relative;display:grid;grid-template-columns:max-content fit-content(12rem) max-content max-content minmax(8rem,1fr)}
table.audit :is(thead,tbody,tr){display:contents}
table.audit td{border-bottom:0;padding-bottom:.25rem}
table.audit td.change-cell{grid-column:1/-1;display:grid;grid-template-columns:subgrid;padding:0 0 .625rem;border-bottom:1px solid var(--row-border)}
table.audit tr:last-child>td.change-cell{border-bottom:0}
table.audit td.change-cell::before{content:attr(data-label);content:attr(data-label) / "";padding:.0625rem 1rem 0;font-size:.6875rem;color:var(--muted-fg)}
table.audit td.change-cell>div{grid-column:2/-1;min-width:0;padding:0 1rem}
table.audit .change{max-width:none;font-size:.75rem}
}
@container (width<=48rem){
table.audit thead{display:none}
table.audit,table.audit tbody,table.audit tr,table.audit td{display:block;width:100%}
table.audit tr{padding:.625rem 1rem;border-bottom:1px solid var(--row-border)}
table.audit tr:last-child{border-bottom:0}
table.audit td{display:grid;grid-template-columns:5.5rem minmax(0,1fr);gap:.75rem;padding:.1875rem 0;border:0;text-align:left}
table.audit td::before{content:attr(data-label);font-size:.6875rem;font-weight:550;color:var(--muted-fg);padding-top:.125rem}
table.audit tbody tr:hover>td{background:none}
table.audit .change{max-width:none}
}
form.add{display:flex;flex-direction:column}
.form-body{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem;padding:1rem}
.form-body .wide{grid-column:1/-1}
.pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem}
fieldset{margin:0;padding:0;border:0;min-width:0}
fieldset>legend{padding:0;margin-bottom:.375rem}
.choices{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.5rem}
.choice{position:relative;display:flex;gap:.625rem;align-items:flex-start;padding:.625rem .75rem;border:1px solid var(--input);border-radius:var(--radius);cursor:pointer;transition:border-color .15s,background-color .15s}
.choice:hover{background:var(--hover)}
.choice input{margin:.1875rem 0 0}
.choice strong{display:block;font-size:.8125rem;font-weight:550}
.choice span{display:block;font-size:.75rem;color:var(--muted-fg)}
.choice:has(input:checked){border-color:var(--primary);background:var(--primary-soft)}
.choice:has(input:focus-visible){outline:2px solid var(--ring);outline-offset:2px}
.choice input:focus-visible{outline:none}
.form-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.75rem;padding:.75rem 1rem;background:var(--muted);border-bottom-left-radius:var(--radius-lg);border-bottom-right-radius:var(--radius-lg)}
.form-foot p{font-size:.75rem;color:var(--muted-fg);display:flex;align-items:center;gap:.375rem}
.empty{display:flex;flex-direction:column;align-items:center;text-align:center;gap:.375rem;padding:2rem 1.5rem}
.empty .empty-icon{display:grid;place-items:center;width:2.25rem;height:2.25rem;margin-bottom:.25rem;border-radius:var(--radius);background:var(--muted);color:var(--muted-fg)}
.empty h3{font-size:.875rem;font-weight:550}
.empty p{font-size:.75rem;color:var(--muted-fg);max-width:26rem}
dl.kv>div{display:flex;justify-content:space-between;align-items:baseline;gap:1rem;padding:.625rem 1rem}
dl.kv dt{color:var(--muted-fg);font-size:.8125rem}
dl.kv dd{text-align:right;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
dl.kv>div.kv-block{flex-direction:column;align-items:stretch;gap:.5rem}
dl.kv>div.kv-block dd{text-align:left;min-width:0}
pre.status-output{margin:0;padding:.5rem .75rem;border-radius:var(--radius);background:var(--muted);font:.75rem/1.5 var(--mono);white-space:pre-wrap;overflow-wrap:anywhere;max-height:20rem;overflow:auto;display:flex;flex-direction:column-reverse}
.notice{display:flex;align-items:flex-start;gap:.625rem;padding:.75rem 1rem;border-radius:var(--radius-lg);border:1px solid var(--border);background:var(--card);box-shadow:var(--shadow);font-size:.8125rem}
.notice[hidden]{display:none}
.notice[data-tone=err]{border-color:var(--err-line);background:var(--err-soft)}
.notice[data-tone=err] svg.i{color:var(--err)}
.notice[data-tone=ok] svg.i{color:var(--ok)}
.notice .msg{flex:1;white-space:pre-wrap;overflow-wrap:anywhere}
.notice .btn{margin:-.25rem -.5rem -.25rem 0}
.notice-ico-ok,.notice-ico-err{display:none}
.notice[data-tone=ok] .notice-ico-ok,.notice[data-tone=err] .notice-ico-err{display:inline}
.save-note{font-size:.75rem;color:var(--muted-fg)}
.save-note:empty{display:none}
.muted{color:var(--muted-fg)}
table.cli-overrides td.actions{white-space:nowrap}
.cli-update-status{padding:.75rem 1rem;border-top:1px solid var(--row-border);display:flex;flex-direction:column;gap:.375rem}
.cli-update-status[hidden]{display:none}
.cli-update-status .row-title h4{font-size:.8125rem;font-weight:550;margin:0}
.cli-update-status details.tools{margin:0;border:1px solid var(--row-border);border-radius:var(--radius)}
.cli-update-status [data-cli-update-follow]{align-self:flex-start}
@media (max-width:640px){table.cli-overrides td.actions{white-space:normal;text-align:left}}
@media (max-width:860px){
.shell{grid-template-columns:minmax(0,1fr);background:none}
.side{position:sticky;top:0;z-index:10;height:auto;flex-direction:column;gap:.5rem;padding:.625rem .75rem .5rem;border-right:0;border-bottom:1px solid var(--border);background:color-mix(in oklab,var(--sidebar) 94%,transparent);backdrop-filter:saturate(1.1) blur(12px)}
.brand{padding:0 .25rem}
.nav{flex-direction:row;gap:.25rem;overflow-x:auto;scrollbar-width:none;margin:0 -.75rem;padding:0 .75rem .125rem}
.nav-group{display:contents}
.nav-group-label{display:none}
.nav::-webkit-scrollbar{display:none}
.nav a{flex:none;min-height:2.25rem;padding:.375rem .75rem}
.nav .count,.nav .flag{margin-left:.125rem}
.side-foot{display:none}
main{padding:1.5rem 1rem 3rem}
html{scroll-padding-top:7rem}
section{scroll-margin-top:7rem}
.content{gap:2rem}
}
@media (max-width:640px){
body{font-size:15px}
input[type=text],input[type=url],input[type=password],input[type=number],select{font-size:16px;height:2.75rem}
select.sel-sm{height:2.25rem;font-size:16px}
.btn{height:2.5rem;padding:0 .875rem;font-size:.875rem}
.btn-sm{height:2.25rem;padding:0 .625rem;font-size:.8125rem}
.row{grid-template-columns:minmax(0,1fr);gap:.625rem}
.row-control{justify-content:flex-start}
.row>.row-control:has(.switch){position:absolute;right:1rem;top:.875rem}
.row:has(>.row-control .switch){position:relative;padding-right:4.25rem}
.row-extra{grid-template-columns:minmax(0,1fr)}
.row-extra>.test-build{order:1}
.row-extra:has(>.test-build)>.fields:not(.list){order:2}
.test-build-head{grid-template-columns:minmax(0,1fr)}
.test-build-head>.btn{justify-self:start}
.fields{max-width:none}
.fields.list{max-width:none}
.variable{grid-template-columns:minmax(0,1fr) auto auto;grid-template-areas:"name secret remove" "value value value" "note note note"}
.inline-field{display:grid;grid-template-columns:minmax(0,1fr) auto}
.inline-field:has(>input[type=checkbox]){grid-template-columns:auto minmax(0,1fr)}
.inline-field:has(>input[type=radio]){grid-template-columns:auto auto auto minmax(0,1fr)}
.server-head{grid-template-columns:minmax(0,1fr) auto}
.form-body,.pair{grid-template-columns:minmax(0,1fr)}
.choices{grid-template-columns:minmax(0,1fr)}
.switch{width:2.75rem;height:1.5rem}
.switch::before{width:1.25rem;height:1.25rem}
.switch:is([aria-checked=true],:checked)::before{transform:translateX(1.25rem)}
table.stacked thead{display:none}
table.stacked,table.stacked tbody,table.stacked tr,table.stacked td{display:block;width:100%}
table.stacked tr{padding:.625rem 1rem;border-bottom:1px solid var(--row-border)}
table.stacked tr:last-child{border-bottom:0}
table.stacked td{display:grid;grid-template-columns:5.5rem minmax(0,1fr);gap:.75rem;padding:.1875rem 0;border:0;text-align:left}
table.stacked td::before{content:attr(data-label);font-size:.6875rem;font-weight:550;color:var(--muted-fg);padding-top:.125rem}
table.stacked td.actions{white-space:normal}
table.tools-table tr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.25rem .75rem;align-items:center}
table.tools-table td{display:block;padding:0}
table.tools-table td::before{display:none}
table.tools-table td.tool{grid-column:1/-1;font-weight:550}
table.tools-table td.cls>div{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem}
table.tools-table td.cls .src{display:inline;margin:0}
table.tools-table td.exp{grid-row:3;font-size:.75rem;color:var(--muted-fg)}
table.tools-table td.exp>div::before{content:"Exposure "}
table.tools-table td.actions{grid-column:2;grid-row:2/4;text-align:right}
table.tools-table td.actions>div{display:flex;flex-direction:column;align-items:flex-end;gap:.25rem}
table.stacked tbody tr:hover>td{background:none}
.change{max-width:none}
}
.skill-extra{grid-column:1/-1;display:flex;flex-direction:column;gap:.5rem;min-width:0}
[data-skill-row] .desc code{overflow-wrap:anywhere}
.skill-scope{display:flex;flex-wrap:wrap;align-items:center;gap:.375rem .5rem;margin-top:.5rem}
.skill-scope-label{font-size:.6875rem;font-weight:550;color:var(--muted-fg)}
.skill-scope-badges{display:flex;flex-wrap:wrap;align-items:center;gap:.25rem}
.tag-scope-all{color:var(--fg);background:var(--muted)}
.tag-scope{color:var(--fg);border-color:color-mix(in oklab,var(--primary) 38%,transparent);background:var(--primary-soft)}
.skill-scope-editor{display:flex;flex-direction:column;gap:.625rem;padding:.75rem;border:1px solid var(--border);border-radius:var(--radius);background:var(--muted)}
.scope-picker{display:flex;flex-direction:column;gap:.5rem}
.scope-picker .hint{font-size:.75rem;color:var(--muted-fg)}
.scope-chips{display:flex;flex-wrap:wrap;align-items:center;gap:.375rem}
.scope-sep{width:1px;height:1.125rem;background:var(--border);margin:0 .125rem}
.scope-chip{display:inline-flex;align-items:center;gap:.375rem;min-height:1.75rem;padding:.1875rem .625rem;border:1px solid var(--input);border-radius:999px;background:var(--card);font-size:.75rem;font-weight:500;color:var(--fg);cursor:pointer;user-select:none;transition:border-color .15s,background-color .15s}
.scope-chip:hover{background:var(--hover)}
.scope-chip input{margin:0;width:.8125rem;height:.8125rem;cursor:pointer}
.scope-chip:has(input:checked){border-color:var(--primary);background:var(--primary-soft)}
.scope-chip:has(input:focus-visible){outline:2px solid var(--ring);outline-offset:2px}
.scope-chip input:focus-visible{outline:none}
.scope-err{color:var(--err);margin-top:0}
.scope-editor-actions{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem}
.skill-actions{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem}
.skill-actions .spacer{flex:1}
.skill-out:empty{display:none}
.skill-out{display:flex;flex-direction:column;align-items:flex-start;gap:.5rem;padding:.75rem 0 0;border-top:1px solid var(--row-border);font-size:.8125rem;min-width:0}
.skill-out pre{align-self:stretch}
form[data-skill-install] .skill-out{padding:.75rem 1rem}
.skill-out pre{margin:0;max-height:24rem;overflow:auto;padding:.75rem;border-radius:var(--radius);background:var(--muted);font-family:var(--mono);font-size:.75rem;white-space:pre-wrap;overflow-wrap:anywhere}
.skill-out ul{margin:0;padding-left:1.25rem}
.skill-out .err{color:var(--err)}
.skill-pick{display:flex;gap:.5rem;align-items:flex-start;padding:.5rem 0;border-top:1px solid var(--row-border)}
.skill-pick:first-of-type{border-top:0}
.skill-pick .note{display:block;font-size:.75rem;color:var(--muted-fg)}
.section-actions{display:flex;flex-wrap:wrap;gap:.5rem}
.grace-choices{display:flex;flex-direction:column;gap:.5rem}
.grace-choices input[type=number]{width:5.5rem}
.grace-choices .hint{font-size:.75rem;color:var(--muted-fg)}
table.workspaces td>div{min-width:0;overflow-wrap:break-word}
table.workspaces td[data-label=Purged],table.workspaces td[data-label="Referenced by"]{min-width:8.5rem}
table.workspaces td.actions{padding-left:.5rem}
table.workspaces td[data-label=Workspace] strong,table.workspaces code{overflow-wrap:normal;word-break:keep-all}
table.workspaces td:is([data-label=Status],[data-label=Purged]) .src{overflow-wrap:anywhere}
table.workspaces .files{min-width:5.5rem;white-space:nowrap;font-variant-numeric:tabular-nums}
table.workspaces td.files>div{white-space:normal;overflow-wrap:normal;word-break:keep-all}
table.workspaces tr.wt>td:first-child{padding-left:2rem;position:relative}
table.workspaces tr.wt>td:first-child::after{content:"";position:absolute;left:1.125rem;top:0;bottom:50%;width:.5rem;border-left:1px solid var(--border);border-bottom:1px solid var(--border);border-bottom-left-radius:.25rem}
.workspace-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:.25rem .5rem}
.workspace-actions .hint{font-size:.6875rem;color:var(--err)}
.sweep-out{display:flex;flex-direction:column;gap:.375rem;padding:.75rem 1rem;font-size:.8125rem}
.sweep-out ul{margin:0;padding-left:1.125rem}
.sweep-out .note{font-size:.75rem;color:var(--muted-fg)}
.sweep-out .err{color:var(--err)}
.dialog{max-width:28rem;width:calc(100% - 2rem);padding:1.25rem;border:1px solid var(--border);border-radius:var(--radius-lg);background:var(--card);color:var(--fg);box-shadow:0 24px 48px -12px rgb(0 0 0/35%)}
.dialog::backdrop{background:rgb(0 0 0/45%)}
.dialog h3{font-size:.9375rem;font-weight:600;margin-bottom:.5rem}
.dialog .field{margin-top:.75rem}
.dialog .callout{margin:.75rem 0 0}
.dialog .field input{width:100%}
.purge-goes{margin:.375rem 0;padding-left:1.125rem;font-family:var(--mono);font-size:.75rem;overflow-wrap:anywhere}
.btn-destroy{background:var(--err);border-color:var(--err);color:#fff}
.btn-destroy:hover{background:color-mix(in oklab,var(--err) 88%,var(--bg))}
.dialog-foot{display:flex;justify-content:flex-end;gap:.5rem;margin-top:1rem}
@media (max-width:640px){table.workspaces td[data-label=Purged],table.workspaces td[data-label="Referenced by"],table.workspaces .files{min-width:0}table.workspaces tr.wt>td:first-child{padding-left:0}table.workspaces tr.wt>td:first-child::after{display:none}table.workspaces tr.wt{padding-left:1.5rem}.workspace-actions{justify-content:flex-start}}
.change-main{max-width:var(--content-w);margin:0 auto;padding:2.5rem 1.25rem 4rem;display:flex;flex-direction:column;gap:1.5rem}
.change-block{padding:.75rem 1rem;display:flex;flex-direction:column;gap:.5rem;min-width:0}
.change-block h3{font-size:.875rem;font-weight:600}
.change-block ul{margin:0;padding-left:1.125rem}
pre.diff,pre.text{margin:0;padding:.5rem .75rem;border-radius:var(--radius);background:var(--muted);font:.8125rem/1.5 var(--mono);white-space:pre-wrap;overflow-wrap:anywhere;max-height:32rem;overflow:auto}
pre.diff.diff-compact,pre.text.diff-compact{max-height:14rem}
pre.diff span{display:block}
pre.diff .add{background:var(--ok-soft);color:var(--ok)}
pre.diff .del{background:var(--err-soft);color:var(--err)}
.url-host{font-weight:700;color:var(--fg);background:var(--warn-soft);padding:0 .125rem;border-radius:.25rem}
.change-answer{display:flex;flex-wrap:wrap;gap:.5rem .75rem;align-items:center;padding:.75rem 1rem}
.change-answer .field{flex:1 1 16rem}
.change-actions{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem}
.pending-banner{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:.5rem 1rem;padding:.5rem .875rem;border-radius:var(--radius-lg);border:1px solid var(--warn-line);background:var(--warn-soft);font-size:.8125rem}
.pending-banner-msg{display:flex;align-items:center;gap:.5rem;min-width:0}
.pending-banner-msg svg.i{color:var(--warn)}
.pending-banner-msg strong{font-weight:600}
.change-queue{gap:1rem}
.change-card.has-conflict{border-color:var(--warn-line)}
.change-card.is-resolved{opacity:.78}
.change-card-head{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:.5rem 1rem;align-items:start;padding:.875rem 1rem}
.change-card-head h2{font-size:.9375rem;font-weight:600}
.change-reasons{padding:.625rem 1rem;font-size:.75rem;color:var(--muted-fg);display:flex;flex-direction:column;gap:.25rem}
.change-reasons-label{font-weight:550;color:var(--fg)}
.change-reasons ul{margin:0;padding-left:1.125rem}
.change-card-items>*+*{border-top:1px solid var(--row-border)}
.change-applies{padding:.5rem 1rem;margin:0;max-width:none}
.change-conflict{background:var(--warn-soft);border-color:var(--warn-line)}
.change-conflict-head{padding:.75rem 1rem .5rem;display:flex;flex-direction:column;gap:.25rem}
.change-conflict-head strong{font-size:.8125rem;font-weight:600;color:var(--warn)}
.change-conflict-head .desc{margin:0;color:var(--fg)}
.change-conflict-body{padding:0 0 .25rem}
.conflict-table th{background:color-mix(in oklab,var(--warn-soft) 70%,var(--card))}
.conflict-redacted{color:var(--muted-fg);font-style:italic}
.change-card-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:.5rem .75rem;padding:.625rem 1rem;background:var(--muted);border-bottom-left-radius:var(--radius-lg);border-bottom-right-radius:var(--radius-lg)}
.change-card-foot .save-note{margin-right:auto}
@media (max-width:640px){.change-card-head{grid-template-columns:minmax(0,1fr)}.change-card-head>.btn{justify-self:start;margin-left:-.625rem}.change-card-foot{justify-content:flex-start}.change-card-foot .save-note{flex-basis:100%;margin-right:0}}
@media (pointer:coarse){.btn-sm{min-height:2.25rem}.scope-chip{min-height:2.25rem;padding:.25rem .75rem}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{transition-duration:0s!important;animation-duration:1.5s!important}}
@media (forced-colors:active){.switch{border:1px solid ButtonText}.switch::before{background:ButtonText}.pill,.tag{border:1px solid}}`;
