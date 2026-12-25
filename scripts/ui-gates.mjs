#!/usr/bin/env node
/**
 * client.js UI 门禁（面板美化计划的可执行测试件，见 plans/2026-11-06-composer-panel-beautify）：
 *   ① node --check 语法；
 *   ② DICTS zh/en 键集双向相等（Review Focus #2 单 locale）；
 *   ③ 所有 t('字面键') 在 zh 与 en 都存在（英文界面不露裸键）；
 *   ④ 所有 h(Icon, { n: '字面' }) 的 n ∈ ICON_PATHS（图标引用完整性）；
 *   ⑤ CSS 隔离：旧 .ssm-* 规则区零 ssm-p- 污染、新区只含 .ssm-p- / .ssm-s- / .ssm-chip-btn 三类新前缀（同一视觉轨道的机械证明，spec 2026-11-07 §6.1），
 *      并证明退役旧类（§5.5 矩阵 + Task 6.3 清理清单）既没在 CSS 里长回来、也没被 JS className 字面引用。
 *   ⑥ 面板秒开：Panel 首屏吃 chip 预拉的 bus 快照（seed），且 seed 传入前比对 sessionId。
 *   ⑦ 徽章词表：每个用到的 `kind:'…'` 必须在 CSS 里有 `.ssm-p-tag-<kind>` 规则（PBadge 直接拼类名，缺规则只静默渲染成裸文本）。
 *   ⑧ 图标色变体行内抬回：每条单类 `.ssm-p-icon-<x>{color:C}` 必须有同色 `.ssm-p-row>.ssm-p-icon-<x>` 抬回规则、且位于行基规则之后
 *      （行基规则 (0,2,0) 压过单类 (0,1,0)，静息态被压白——坑两次：.ssm-s-btn / .ssm-p-icon-warn，2026-12-25 retro）。
 * 用法: node scripts/ui-gates.mjs  （退出码 0=全绿；FAIL 列明细）
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const FILE = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js');
const src = fs.readFileSync(FILE, 'utf8');
const fails = [];

// ① 语法
const chk = spawnSync(process.execPath, ['--check', FILE], { encoding: 'utf8' });
if (chk.status !== 0) fails.push(`syntax: ${String(chk.stderr).trim().split('\n')[0]}`);

// 平衡括号切片（跳过字符串字面量），从 startIdx 处的 '{' 起到匹配 '}'
function sliceBalanced(text, startIdx) {
  let depth = 0, i = startIdx, q = null, esc = false;
  for (; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === q) q = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { q = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return text.slice(startIdx, i + 1); }
  }
  return null;
}
function evalLiteral(name) {
  const m = new RegExp(`const ${name} = \\{`).exec(src);
  if (!m) return null;
  const lit = sliceBalanced(src, src.indexOf('{', m.index + m[0].length - 1));
  if (!lit) return null;
  try { return new Function(`return ${lit}`)(); } catch { return null; }
}

// ② DICTS zh/en 键集相等
const dicts = evalLiteral('DICTS');
if (!dicts || !dicts.zh || !dicts.en) fails.push('DICTS: 无法提取 zh/en 对象字面量');
else {
  const zh = new Set(Object.keys(dicts.zh)), en = new Set(Object.keys(dicts.en));
  for (const k of zh) if (!en.has(k)) fails.push(`locale: 键 "${k}" 只在 zh（en 缺失→英文界面露裸键）`);
  for (const k of en) if (!zh.has(k)) fails.push(`locale: 键 "${k}" 只在 en（zh 缺失）`);

  // ③ t('字面键') 引用完整性（动态 t(var)/t(模板) 不在检查范围）
  for (const m of src.matchAll(/\bt\('([A-Za-z0-9_]+)'\)/g)) {
    const k = m[1];
    if (!zh.has(k)) fails.push(`t(): 键 "${k}" 不在 DICTS.zh`);
    if (!en.has(k)) fails.push(`t(): 键 "${k}" 不在 DICTS.en`);
  }
}

// ④ Icon 引用 ∈ ICON_PATHS（ICON_PATHS 未定义时跳过——Task 1 之前的基线）
const iconPaths = evalLiteral('ICON_PATHS');
if (iconPaths) {
  for (const m of src.matchAll(/h\(Icon,\s*\{[^}]*?\bn:\s*'([a-zA-Z]+)'/g)) {
    if (!(m[1] in iconPaths)) fails.push(`Icon: n="${m[1]}" 不在 ICON_PATHS`);
  }
  for (const [k, v] of Object.entries(iconPaths)) {
    if (typeof v !== 'string' || !v.trim()) fails.push(`ICON_PATHS.${k}: 空或非字符串`);
  }
}

// ⑤ CSS 隔离（ADR-0004 / spec 2026-11-07 §6.1）：旧区（CSS 串开头→「面板美化」标记）零 ssm-p- 污染；
//    新区选择器只许 .ssm-p-*/.ssm-s-*/.ssm-chip-btn（@keyframes 步进 from/to/% 豁免；@media 头剥除）
const MARK = '/* 面板美化';
const mIdx = src.indexOf(MARK);
if (mIdx === -1) fails.push('css-sep: 找不到 CSS 隔离标记「/* 面板美化」');
else {
  const cssStart = src.lastIndexOf('`', mIdx);
  if (cssStart === -1) fails.push('css-sep: 标记不在 CSS 模板串内');
  else {
    const oldRegion = src.slice(cssStart, mIdx);
    if (oldRegion.includes('ssm-p-')) fails.push('css-sep: 旧区出现 ssm-p-（新类写进了旧区，隔离标记形同虚设）');
    // ⑤b 退役类残留（spec 2026-11-07 §5.5 矩阵 + Task 6.3 清理清单）：这些类在设置页/右栏迁移后归零、已删；
    //    CSS 全区（剥注释，历史提及不算）不得再出现，JS 区所有字符串字面量也不得再引用——防「删了又长回来」的机械证明。
    const DELETED = [
      // composer 改版（2026-11-06）前就退役的弹框旧类
      'ssm-overlay', 'ssm-panel', 'ssm-pick', 'ssm-cur-tag', 'ssm-chips', 'ssm-chip',
      // 本次（2026-11-07 Task 6.3）：设置页/右栏迁移后归零 + TaskStrip 明细行迁 banner 语态后归零
      'ssm-head', 'ssm-x', 'ssm-root', 'ssm-task', 'ssm-err', 'ssm-sec', 'ssm-on',
      'ssm-gray', 'ssm-desc-en', 'ssm-empty', 'ssm-settings', 'ssm-tabs', 'ssm-tab', 'ssm-tab-on',
      'ssm-srow', 'ssm-tag', 'ssm-tag-warn', 'ssm-diag-row', 'ssm-lvl', 'ssm-lvl-warn', 'ssm-lvl-error',
      'ssm-lvl-info', 'ssm-rp', 'ssm-click',
      // 新区退役（composer 行骨架收口进 RowShell）
      'ssm-p-rowwrap',
    ];
    const cssAll = src.slice(cssStart, src.indexOf('`', mIdx)).replace(/\/\*[\s\S]*?\*\//g, '');
    for (const cls of DELETED) {
      if (new RegExp('\\.' + cls + '(?![\\w-])').test(cssAll)) fails.push(`css-clean: CSS 残留已删类 .${cls}（清理清单已删，不该再出现）`);
    }
    // JS 扫描口径（终审 Minor 1 增强）：旧实现只吃完整 `className:'…'` 引号字面，
    // 漏 `'a' + (c?'b':'')` 的拼接尾与 `` x ${c?'b':''} `` 模板串内片段（假绿方向）。
    // 改为对 JS 区（CSS 区外）逐字符串字面量扫描：带注释/转义意识的分词器取出每个引号/模板串的内容
    // （模板串连 ${…} 内的嵌套串一并纳入，正是旧版漏掉的片段），再按词边界匹配 DELETED 类
    // （尾界 (?![\w-]) 照旧；前界 (?<![\w-]) 防 ssm-p-* 新类误吃 ssm-* 旧类）。当前实况无引用，增强后仍须 PASS。
    function jsStringLiterals(text) {
      const out = [];
      let i = 0, q = null, esc = false, start = 0, lineC = false, blockC = false;
      while (i < text.length) {
        const c = text[i], n = text[i + 1];
        if (lineC) { if (c === '\n') lineC = false; i++; continue; }
        if (blockC) { if (c === '*' && n === '/') { blockC = false; i += 2; } else i++; continue; }
        if (q) {
          if (esc) { esc = false; i++; continue; }
          if (c === '\\') { esc = true; i++; continue; }
          if (c === q) { out.push(text.slice(start, i)); q = null; i++; continue; }
          i++; continue;
        }
        if (c === '/' && n === '/') { lineC = true; i += 2; continue; }
        if (c === '/' && n === '*') { blockC = true; i += 2; continue; }
        if (c === "'" || c === '"' || c === '`') { q = c; start = i + 1; i++; continue; }
        i++;
      }
      return out;
    }
    for (const lit of jsStringLiterals(src.slice(0, cssStart))) {
      for (const cls of DELETED) {
        if (new RegExp('(?<![\\w-])' + cls + '(?![\\w-])').test(lit)) {
          fails.push(`css-clean: JS 字符串仍引用已删类 .${cls}`);
          break;
        }
      }
    }
    const newRegion = src.slice(mIdx, src.indexOf('`', mIdx));
    for (const raw of newRegion.split('}')) {
      const noComment = raw.replace(/\/\*[\s\S]*?\*\//g, '');
      const brace = noComment.indexOf('{');
      if (brace === -1) continue;
      const sel = noComment.slice(0, brace).replace(/@keyframes[^{]*|@media[^{]*/g, '').trim();
      for (const s of sel.split(',')) {
        const c = s.trim();
        if (!c || /^(from|to|\d+%|0%)$/.test(c)) continue;
        if (!/^\.ssm-(p-|s-|chip-btn)/.test(c)) fails.push(`css-sep: 新区选择器 "${c}" 不属于 .ssm-p-*/.ssm-s-*/.ssm-chip-btn`);
      }
    }
  }
}

// ⑥ 面板秒开（性能回归 2026-11-07）：开面板不得再从 null 起等一轮 RPC——
//    Panel 首屏必须吃 chip 挂载时预拉的 bus 快照，且快照要按 sessionId 比对后才传入（防跨会话串台）。
if (!/function Panel\(\{[^}]*\bseed\b/.test(src)) fails.push('fast-open: Panel 未接 seed 参数（开面板仍从 null 起，骨架屏必然等满一个来回）');
if (!src.includes('React.useState(seed ?? null)')) fails.push('fast-open: Panel 首屏未用 seed 初始化（预拉快照被丢掉）');
if (!src.includes('seed: b.state?.sessionId === b.sessionId ? b.state : null')) fails.push('fast-open: OverlayHost 传入 seed 未比对 sessionId（跨会话快照会串台）');

// ⑦ 徽章词表（终审 2026-11-20 建议）：PBadge 把 kind 直接拼成 `ssm-p-tag-${kind}`——新造一个 CSS 里没有的
//    kind 不报错，只渲染成无样式裸文本。词表以 CSS 为准（`.ssm-p-tag-*` 就是徽章语汇）：
//    代码里出现的每个 `kind:'…'` 字面量，要么有对应类名（是徽章），要么在这条非徽章名单里（setConfirm/setMsg
//    的 kind 不拼类名）——两头都不沾就红，逼新 kind 当场表态。PBadge 签名一并钉住：它改名后这条门禁会静默失效。
if (!/function PBadge\(\{ kind, text \}\)/.test(src)) fails.push('badge-kinds: PBadge 签名变了（kind→ssm-p-tag-${kind} 的拼类口径要同步改这条门禁）');
const BADGE_CSS = new Set([...src.matchAll(/\.ssm-p-tag-([a-z]+)(?![\w-])/g)].map((m) => m[1]));
const NON_BADGE_KINDS = ['switch', 'del', 'err', 'ok']; // setConfirm（确认弹窗动作）/ setMsg（操作结果语态）的 kind
const USED_KINDS = new Set([...src.matchAll(/kind:\s*'([a-z]+)'/g)].map((m) => m[1]));
if (!USED_KINDS.size) fails.push("badge-kinds: 抽不到任何 kind:'…' 字面量（门禁口径失效，别当绿）");
for (const k of USED_KINDS) {
  if (BADGE_CSS.has(k) || NON_BADGE_KINDS.includes(k)) continue;
  fails.push(`badge-kinds: 出现 kind:'${k}'——既不是徽章语汇（CSS 无 .ssm-p-tag-${k}，会渲染成裸文本），也不在非徽章 kind 名单里：新徽章先写 CSS 类，新非徽章 kind 要进 NON_BADGE_KINDS`);
}
for (const k of BADGE_CSS) {
  if (!new RegExp(`kind:\\s*'${k}'`).test(src)) fails.push(`badge-kinds: CSS 有 .ssm-p-tag-${k} 但代码没用到（徽章语汇里的死类，删掉别留假词表）`);
}

// ⑧ 图标色变体行内抬回（2026-12-25 retro：坑两次——行基规则「.ssm-p-row>.ssm-p-icon-btn」(0,2,0) 压过单类色规则
//    (0,1,0)，静息态被压白：.ssm-s-btn 第一次、.ssm-p-icon-warn 第二次用户验收报白钮）。每条单类
//    「.ssm-p-icon-<x>{color:C}」（x≠btn）必须有同色行内抬回「.ssm-p-row>.ssm-p-icon-<x>{color:C}」，
//    且位于行基规则之后（同特异性 0,2,0 源码顺序决胜）。hover 不纳入——hover 走标准语态是故意的（icon-danger 先例）。
{
  const baseIdx = src.indexOf('.ssm-p-row>.ssm-p-icon-btn{');
  if (baseIdx < 0) fails.push('icon-colors: 行基规则「.ssm-p-row>.ssm-p-icon-btn」缺失（抬回检查失去锚）');
  else {
    for (const m of src.matchAll(/(?<![\w>-])\.ssm-p-icon-([a-z][a-z0-9-]*)\{color:([^}]+)\}/g)) {
      const name = m[1];
      if (name === 'btn') continue;
      const pull = new RegExp(`\\.ssm-p-row>\\.ssm-p-icon-${name}\\{color:${m[2].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\}`).exec(src);
      if (!pull) fails.push(`icon-colors: 色变体 .ssm-p-icon-${name} 缺行内抬回规则 .ssm-p-row>.ssm-p-icon-${name}{color:同}（行基规则 (0,2,0) 压过单类 (0,1,0) → 静息态被压白，用户 2026-12-25 报白钮）`);
      else if (pull.index < baseIdx) fails.push(`icon-colors: 抬回规则 .ssm-p-row>.ssm-p-icon-${name} 必须在 .ssm-p-row>.ssm-p-icon-btn 之后（同特异性 0,2,0 源码顺序决胜）`);
    }
  }
}

if (fails.length) {
  console.log('UI GATES: FAIL');
  for (const f of fails) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('UI GATES: PASS');
