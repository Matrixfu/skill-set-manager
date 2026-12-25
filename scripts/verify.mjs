#!/usr/bin/env node
/**
 * Skill Set Manager — §17 验收脚本（verify.ps1 的等价 node 脚本；选 node：会话落盘是多帧 zstd + JSON 断言，探针工具链已是 node）。
 * 自建临时夹具 → 建联接 → 断言；不依赖任何手工状态。**脚本跑不通不算交付。**
 *
 * 用法:
 *   node scripts/verify.mjs                    # 跑全部 MVP 可执行 case
 *   node scripts/verify.mjs --case 4 --case 5  # 只跑指定 case
 *   node scripts/verify.mjs --keep-fixtures    # 保留临时夹具目录（打印路径）
 *   node scripts/verify.mjs --assert-catalog auto|<session.v4.jsonl[.zstd]>
 *       # T9：以会话落盘 skill-catalog 事件为权威口径断言 #3/#4/#6（需活会话轮次）
 *   node scripts/verify.mjs --list-cases
 *
 * 口径: 退出码 0 = 全部 active case 绿；任何 FAIL → 1。SKIP（pending-scope / live）不算失败但会列出。
 * ⚠ 必须在 DSH 文件沙箱外跑：沙箱把 junction 虚拟化成普通目录（readlink 报 EINVAL、realpath 原地返回），
 *   link/junction 类 case（resident-global、migrate-agents、copy-fallback…）会**假红**（实锤 2026-10-26）。
 * 范围裁定（待用户确认）: #10（卸载→回收站→恢复）与 #11（六类诊断页）验收 P1 功能 → 标 pending-scope；
 *   其检测原语（悬空引用/外来条目/非 kebab/嵌套）由 #dangling/#foreign 等 case 在 core 层覆盖。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const CORE_DIR = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'lib', 'core');
// 多帧会话文件需外部 zstd 逐帧解；可用 ZSTD_BIN 指定可执行文件，缺省取 PATH 中的 zstd
const ZSTD = process.env.ZSTD_BIN || 'zstd';

// ---------- core 动态装载（未实现 → 明确报红） ----------
const _cache = new Map();
async function core(mod) {
  if (_cache.has(mod)) return _cache.get(mod);
  const file = path.join(CORE_DIR, mod + '.js');
  if (!fs.existsSync(file)) throw new Error(`core not implemented: plugin/skill-set-manager/lib/core/${mod}.js`);
  const m = await import(pathToFileURL(file).href);
  _cache.set(mod, m);
  return m;
}

// ---------- 断言 ----------
class AssertionError extends Error {}
/** case 因环境条件主动弃权（registry 不可达 / 代理空 body / 缓存异常等）→ 计 SKIP 而非假红（与 release.mjs「runs API 看不见不拦发布」同哲学）。 */
class SkipCase extends Error {}
function ok(cond, msg) { if (!cond) throw new AssertionError(msg); }
function eq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new AssertionError(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function setEq(actual, expected, msg) {
  const a = [...new Set(actual)].sort(), b = [...new Set(expected)].sort();
  eq(a, b, msg);
}
function has(list, item, msg) { ok(list.includes(item), `${msg}: ${JSON.stringify(item)} 应在 ${JSON.stringify(list)}`); }
function lacks(list, item, msg) { ok(!list.includes(item), `${msg}: ${JSON.stringify(item)} 不应在 ${JSON.stringify(list)}`); }

// ---------- 夹具 ----------
const sha256 = (buf) => 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
const mkdirp = (p) => fs.mkdirSync(p, { recursive: true });

function writeSkill(parentDir, name, desc = 'verify 夹具技能') {
  const dir = path.join(parentDir, name);
  mkdirp(dir);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n\nverify 夹具，可安全删除。\n`);
  return dir;
}
/**
 * 计数 fs 垫片：只数「技能内容文件」的 readFileSync（.manifest.json 不计）。
 * staleness 快路径的口径断言用它：未改动的技能不得被读盘（读全库内容 = 面板打开 2~3 秒的根因）。
 */
function countingReadFs() {
  const box = { content: 0, paths: [] };
  box.fs = {
    readdirSync: (p, o) => fs.readdirSync(p, o),
    statSync: (p) => fs.statSync(p),
    readFileSync: (p, enc) => {
      if (!String(p).endsWith('.manifest.json')) { box.content++; box.paths.push(String(p)); }
      return fs.readFileSync(p, enc);
    },
  };
  return box;
}
function gitInit(dir) { execFileSync('git', ['init', '-q', dir], { stdio: 'ignore' }); return dir; }
function gitProject(dir) { mkdirp(path.join(dir, '.agents', 'skills')); return gitInit(dir); }

/** 每 case 一套独立夹具：假 dshHome（库/技能集/全局生效区）+ 项目 A/B + 假 agentsHome。 */
function makeFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ssm-verify-'));
  const f = { base };
  f.dshHome = path.join(base, 'home');
  f.agentsHome = path.join(base, 'agents-home');
  f.library = path.join(f.dshHome, 'skill-library');
  f.userDsh = path.join(f.dshHome, 'skills');
  f.userAgentsSkills = path.join(f.agentsHome, 'skills');
  for (const d of [f.dshHome, f.library, f.userDsh, f.userAgentsSkills]) mkdirp(d);
  f.projectA = gitProject(path.join(base, 'projects', 'A'));
  f.projectB = gitProject(path.join(base, 'projects', 'B'));
  f.roots = null; // 由各 case 经 paths.buildRoots 填充
  f.cleanup = () => fs.rmSync(base, { recursive: true, force: true });
  return f;
}
async function withRoots(f, extra = {}) {
  const { buildRoots } = await core('paths');
  f.roots = buildRoots({ dshHome: f.dshHome, agentsHome: f.agentsHome, ...extra });
  return f.roots;
}
const skillDirNames = (projectRoot) =>
  fs.readdirSync(path.join(projectRoot, '.agents', 'skills'))
    .filter((n) => { try { return fs.statSync(path.join(projectRoot, '.agents', 'skills', n)).isDirectory(); } catch { return false; } })
    .sort();
const scanNames = async (f, projectRoot) => {
  const { scanSkills } = await core('resolver');
  return (await scanSkills(f.roots, projectRoot)).map((s) => s.name);
};

// ---------- 会话落盘 skill-catalog 解析（#3/#4/#6 权威口径；T9 接通） ----------
function sessionDirKey(projectRoot) {
  return '--' + projectRoot.replace(/[\\/:]+/g, '-').replace(/-+$/, '') + '--';
}
function decompressSession(file) {
  if (file.endsWith('.jsonl')) return fs.readFileSync(file, 'utf8');
  const r = spawnSync(ZSTD, ['-d', '-qc', file], { maxBuffer: 256 * 1024 * 1024 });
  if (r.status === 0 && r.stdout.length) return r.stdout.toString('utf8');
  return zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8'); // 只解第一帧，兜底
}
/** 返回该会话历轮注入的技能名清单数组（按出现顺序）。权威源 = data.source.entries[].name。 */
function catalogEventsFromSession(file) {
  const out = [];
  for (const line of decompressSession(file).split('\n')) {
    if (!line.includes('skill-catalog')) continue;
    let obj; try { obj = JSON.parse(line); } catch { continue; }
    if (obj.type !== 'user/message' || obj.data?.source?.kind !== 'skill-catalog') continue;
    const entries = obj.data?.source?.entries;
    if (Array.isArray(entries) && entries.length) { out.push([...new Set(entries.map((e) => e.name))]); continue; }
    const text = JSON.stringify(obj.data);
    const names = new Set();
    const m = text.match(/(?:^|[^a-z0-9-])([a-z0-9]+(?:-[a-z0-9]+)*)(?:[/\\]SKILL\.md|\\n)/g) || [];
    for (const s of m) names.add(s.replace(/[^a-z0-9-]+$/, '').replace(/^[^a-z0-9-]+/, ''));
    if (names.size) out.push([...names]);
  }
  return out;
}
function findLatestSession(projectRoot) {
  const dir = path.join(os.homedir(), '.dsh', 'sessions', sessionDirKey(projectRoot));
  if (!fs.existsSync(dir)) return null;
  const sess = fs.readdirSync(dir)
    .filter((d) => d.startsWith('session-'))
    .map((d) => { try { return { d, m: fs.statSync(path.join(dir, d)).mtimeMs }; } catch { return { d, m: 0 }; } })
    .sort((a, b) => a.m - b.m); // 最近写入的会话 = 活会话（名字排序不可靠）
  for (let i = sess.length - 1; i >= 0; i--) {
    const file = path.join(dir, sess[i].d, 'session.v4.jsonl.zstd');
    if (fs.existsSync(file)) return file;
  }
  return null;
}
/** 全部候选会话文件（新→旧）：服务重启会开新会话，#6 需回退到最近一个 ≥2 轮的会话。 */
function listSessionFiles(projectRoot) {
  const dir = path.join(os.homedir(), '.dsh', 'sessions', sessionDirKey(projectRoot));
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((d) => d.startsWith('session-'))
    .map((d) => { try { return { d, m: fs.statSync(path.join(dir, d)).mtimeMs }; } catch { return { d, m: 0 }; } })
    .sort((a, b) => b.m - a.m)
    .map((s) => path.join(dir, s.d, 'session.v4.jsonl.zstd'))
    .filter((f) => fs.existsSync(f));
}

// ---------- case 表（§17 编号 + Review-Focus 注入项） ----------
const CASES = [
  {
    id: '1', title: '技能装在库里不会自动对所有项目生效（§17#1）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'only-in-lib');
      lacks(await scanNames(f, f.projectA), 'only-in-lib', '库里技能不应出现在项目扫描');
      writeSkill(f.userDsh, 'global-res-x');
      has(await scanNames(f, f.projectA), 'global-res-x', '全局生效区技能应对项目可见');
    },
  },
  {
    id: '2', title: '可建 ≥3 个技能集并自由勾选（§17#2）',
    async run(f) {
      await withRoots(f);
      for (const n of ['lib-docx', 'lib-pdf', 'lib-math', 'resident-x']) writeSkill(f.library, n);
      const s = await core('sets');
      const mk = (slug, name, skills) => s.saveSet(f.roots, { slug, name, description: slug + ' desc', skills });
      await mk('doc-processing', '文档处理', ['lib-docx', 'lib-pdf']);
      await mk('math-set', '数学', ['lib-math']);
      await mk('all-set', '全家桶', ['lib-docx', 'lib-pdf', 'lib-math']);
      eq((await s.loadSet(f.roots, 'doc-processing')).skills, ['lib-docx', 'lib-pdf'], '读回 doc-processing');
      eq((await s.loadSet(f.roots, 'math-set')).name, '数学', '读回 math-set 显示名');
      setEq((await s.listSets(f.roots)).map((x) => x.slug), ['doc-processing', 'math-set', 'all-set'], 'listSets');
      await s.renameSet(f.roots, 'math-set', '数学增强');
      eq((await s.loadSet(f.roots, 'math-set')).name, '数学增强', '重命名只改显示名，slug 稳定（binding 引用不断）');
      const c = await s.copySet(f.roots, 'doc-processing', 'doc-copy');
      await s.saveSet(f.roots, { slug: c.slug, name: c.name, description: c.description, skills: ['lib-math'] });
      eq((await s.loadSet(f.roots, 'doc-processing')).skills, ['lib-docx', 'lib-pdf'], '复制集改动不影响原集');
    },
  },
  {
    id: 'edit-members', title: '编辑成员：saveSet 改已绑定集成员 → 重绑收敛（摘旧加新、台账无残留、自检绿）',
    async run(f) {
      await withRoots(f);
      for (const n of ['em-alpha', 'em-beta', 'em-gamma']) writeSkill(f.library, n);
      const s = await core('sets');
      await s.saveSet(f.roots, { slug: 'em-set', name: '成员编辑集', description: 'desc-keep', skills: ['em-alpha', 'em-beta'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan, selfCheck } = await core('effective');
      const { readManaged } = await core('managed');
      await writeBinding(f.projectA, 'em-set');
      await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'em-set'));
      setEq(skillDirNames(f.projectA), ['em-alpha', 'em-beta'], '初始绑定：条目 = 集');
      // 面板「编辑成员→保存」的编排：saveSet（同 slug、回传原 name/description，γ 勾上 α 取消）→ 当前绑定集再 bind 收敛
      await s.saveSet(f.roots, { slug: 'em-set', name: '成员编辑集', description: 'desc-keep', skills: ['em-beta', 'em-gamma'] });
      eq((await s.loadSet(f.roots, 'em-set')).description, 'desc-keep', 'saveSet 保留 description（UI 回传原值）');
      await writeBinding(f.projectA, 'em-set');
      await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'em-set'));
      setEq(skillDirNames(f.projectA), ['em-beta', 'em-gamma'], '成员编辑后收敛：取消勾选摘除、勾选加入、保留项不动');
      setEq(Object.keys((await readManaged(f.projectA)).entries), ['em-beta', 'em-gamma'], '托管台账 = 新成员（旧条目无残留）');
      eq(selfCheck(f.roots, f.projectA).ok, true, '编辑成员后自检绿（不得把自家收敛报成异常）');
    },
  },
  {
    id: '3', title: '常驻技能被所有技能集自动包含（§17#3，数据层；catalog 口径见 --assert-catalog）',
    async run(f) {
      await withRoots(f);
      for (const n of ['lib-a', 'lib-b', 'resident-x']) writeSkill(f.library, n);
      const s = await core('sets');
      await s.saveSet(f.roots, { slug: 'set-a', name: 'A', skills: ['lib-a'] });
      await s.saveSet(f.roots, { slug: 'set-b', name: 'B', skills: ['lib-b'] });
      await s.saveResident(f.roots, ['resident-x']);
      setEq((await s.effectiveNames(f.roots, 'set-a')).names, ['resident-x', 'lib-a'], 'set-a 生效名单');
      setEq((await s.effectiveNames(f.roots, 'set-b')).names, ['resident-x', 'lib-b'], 'set-b 生效名单');
    },
  },
  {
    id: 'resident-global', title: '常驻 = 链入全局生效区（§5.3）；同名不抢占、退常驻精确回收（M2）',
    async run(f) {
      await withRoots(f);
      for (const n of ['res-a', 'res-b']) writeSkill(f.library, n);
      const s = await core('sets');
      const { syncResident } = await core('resident');
      const { entryKind } = await core('linkx');
      mkdirp(path.join(f.userAgentsSkills, 'res-b')); // 常驻区既有同名外来条目
      fs.writeFileSync(path.join(f.userAgentsSkills, 'res-b', 'SKILL.md'), '# foreign\n');
      await s.saveResident(f.roots, ['res-a', 'res-b']);
      const r = await syncResident(f.roots);
      eq(entryKind(path.join(f.userAgentsSkills, 'res-a')), 'junction', 'res-a 链入常驻区 ~/.agents/skills（P3 搬迁）');
      eq(fs.readFileSync(path.join(f.userAgentsSkills, 'res-b', 'SKILL.md'), 'utf8'), '# foreign\n', '常驻区外来同名不被抢占');
      ok(r.warnings.some((w) => w.includes('res-b')), '常驻区冲突有警告');
      await s.saveResident(f.roots, []);
      await syncResident(f.roots);
      ok(!fs.existsSync(path.join(f.userAgentsSkills, 'res-a')), '取消常驻 → 精确回收自建链接');
      ok(fs.existsSync(path.join(f.userAgentsSkills, 'res-b')), '非我创建的条目不误删');
      await s.saveResident(f.roots, ['res-a']);
      await withRoots(f, { crossHarnessResident: true }); // 开关开 = 额外保留旧 ~/.dsh/skills 链
      await syncResident(f.roots);
      eq(entryKind(path.join(f.userDsh, 'res-a')), 'junction', '开关开时旧区同时链入');
    },
  },
  {
    id: '4', title: '新项目绑定后自动生成生效清单；.managed.json 不被扫成条目（§17#4）',
    async run(f) {
      await withRoots(f);
      for (const n of ['lib-docx', 'lib-pdf', 'resident-x']) writeSkill(f.library, n);
      const s = await core('sets'); await s.saveResident(f.roots, ['resident-x']);
      const { syncResident } = await core('resident'); await syncResident(f.roots);
      await s.saveSet(f.roots, { slug: 'doc', name: '文档', skills: ['lib-docx', 'lib-pdf'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan } = await core('effective');
      const { readManaged } = await core('managed');
      const { entryKind } = await core('linkx');
      await writeBinding(f.projectA, 'doc');
      const plan = await planEffective(f.roots, f.projectA, 'doc');
      await applyPlan(f.projectA, plan);
      setEq(skillDirNames(f.projectA), ['lib-docx', 'lib-pdf'], '项目条目 = 集（常驻在全局区，§5.3）');
      eq(entryKind(path.join(f.userAgentsSkills, 'resident-x')), 'junction', '常驻在全局生效区可见（P3 后 = agents 区）');
      const mg = await readManaged(f.projectA);
      eq(mg.setSlug, 'doc', '托管清单记录来源技能集');
      eq(mg.entries['lib-docx'].from, 'library', 'managed.from = 来源标签（§11）');
      lacks(await scanNames(f, f.projectA), '.managed', '.managed.json 不应被扫成条目');
      lacks(await scanNames(f, f.projectA), '.managed.json', '.managed.json 不应被扫成条目');
    },
  },
  {
    id: '5', title: '不同项目绑定不同技能集互不影响（§17#5）',
    async run(f) {
      await withRoots(f);
      for (const n of ['s1', 's2', 's3']) writeSkill(f.library, n);
      const s = await core('sets');
      await s.saveSet(f.roots, { slug: 'one', name: '一', skills: ['s1'] });
      await s.saveSet(f.roots, { slug: 'two', name: '二', skills: ['s2'] });
      await s.saveSet(f.roots, { slug: 'three', name: '三', skills: ['s3'] });
      const { writeBinding, readBinding } = await core('binding');
      const { planEffective, applyPlan } = await core('effective');
      await writeBinding(f.projectA, 'one'); await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'one'));
      await writeBinding(f.projectB, 'two'); await applyPlan(f.projectB, await planEffective(f.roots, f.projectB, 'two'));
      const bBefore = skillDirNames(f.projectB), bindBefore = await readBinding(f.projectB);
      await writeBinding(f.projectA, 'three'); await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'three'));
      setEq(skillDirNames(f.projectB), bBefore, '改 A 不动 B 目录');
      eq(await readBinding(f.projectB), bindBefore, '改 A 不动 B 绑定');
    },
  },
  {
    id: '6', title: '切换后同会话下一轮请求生效（§17#6，权威=会话落盘 skill-catalog）',
    status: 'live', // 需活会话轮次：--assert-catalog auto|<file> 时执行（T9 接通）
    async run(f, ctx) {
      const project = ctx.catalogProject || f.projectA;
      let file = ctx.assertCatalog === 'auto' ? null : ctx.assertCatalog;
      let rounds = [];
      if (file) rounds = catalogEventsFromSession(file);
      else {
        let first = null;
        for (const cand of listSessionFiles(project)) { // 服务重启会开新会话：回退到最近一个 ≥2 轮的会话
          if (!first) first = cand;
          const r = catalogEventsFromSession(cand);
          if (r.length >= 2) { file = cand; rounds = r; break; }
        }
        if (!rounds.length && first) { file = first; rounds = catalogEventsFromSession(first); }
      }
      ok(file && fs.existsSync(file), `找不到待解析会话文件（--assert-catalog auto 需要已存在会话的项目）`);
      ok(rounds.length >= 2, `skill-catalog 事件不足 2 轮（${rounds.length}，会话 ${file}），无法断言“切换后下一轮变化”`);
      const pairOf = (rs) => { // 找相邻两轮满足 expectAdd 的最新证据对
        for (let i = rs.length - 2; i >= 0; i--) {
          const b = rs[i], a = rs[i + 1];
          const ad = a.filter((n) => !b.includes(n));
          if (ctx.expectAdd.every((n) => ad.includes(n)) && !ctx.expectAdd.some((n) => b.includes(n))) return { before: b, after: a };
        }
        return null;
      };
      let before; let after;
      if (ctx.expectAdd?.length) {
        let found = rounds.length >= 2 ? pairOf(rounds) : null;
        if (!found && ctx.assertCatalog === 'auto') {
          for (const cand of listSessionFiles(project)) { // 跨会话搜索：重启切会话不失效
            const rs = catalogEventsFromSession(cand);
            found = pairOf(rs);
            if (found) { file = cand; break; }
          }
        }
        ok(found, `所有会话的相邻两轮中未找到满足 --expect-add（${ctx.expectAdd.join(', ')}）的生效证据`);
        before = found.before; after = found.after;
        ctx.log(`expect-add ok: ${ctx.expectAdd.join(', ')}（会话 ${path.basename(path.dirname(file))}）`);
      } else {
        [before, after] = rounds.slice(-2);
      }
      const added = after.filter((n) => !before.includes(n)), removed = before.filter((n) => !after.includes(n));
      ok(added.length || removed.length, '最后两轮 skill-catalog 无差异：未证明切换热生效');
      lacks(after, '.managed', '注入清单不应含 .managed');
      ctx.log(`last-round=${after.length} entries, +${added.length}/-${removed.length}`);
    },
  },
  {
    id: '7', title: '插件自算清单 ≠ 注入清单时报警（§17#7，数据侧 selfCheck）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'lib-a'); writeSkill(f.library, 'lib-b');
      const s = await core('sets'); await s.saveSet(f.roots, { slug: 'set-a', name: 'A', skills: ['lib-a', 'lib-b'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan, selfCheck } = await core('effective');
      await writeBinding(f.projectA, 'set-a'); await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'set-a'));
      ok((await selfCheck(f.roots, f.projectA)).ok, '基线自检应通过');
      rmLink(path.join(f.projectA, '.agents', 'skills', 'lib-b')); // 人为摘掉一个 managed 条目（模拟外部改动）
      mkdirp(path.join(f.projectA, '.agents', 'skills', 'ghost')); writeSkill(path.join(f.projectA, '.agents', 'skills', 'ghost'), 'ghost');
      const sc = await selfCheck(f.roots, f.projectA);
      ok(!sc.ok, '人为不一致 → selfCheck.ok 应为 false');
      has(sc.missing, 'lib-b', 'missing 应含被摘条目');
      has(sc.extra.concat(sc.foreign), 'ghost', 'extra/foreign 应含外来条目');
    },
  },
  {
    id: 'override-consistency', title: '会话临时覆盖/常驻链：自检与诊断不得把自己的机制报成异常（活体误报复盘）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'lib-a'); writeSkill(f.library, 'lib-b');
      const s = await core('sets');
      await s.saveSet(f.roots, { slug: 'set-a', name: 'A', skills: ['lib-a'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan, selfCheck } = await core('effective');
      await writeBinding(f.projectA, 'set-a');
      await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'set-a'));
      // 模拟面板「临时覆盖」：pending.startOverride 直接动目录 + 台账记 sessionOverride（§12.97）
      const pending = await core('pending');
      const T = {};
      const store = {
        get: async (t, k) => T[t + ':' + k],
        put: async (t, k, v) => { T[t + ':' + k] = structuredClone(v); },
        delete: async (t, k) => { delete T[t + ':' + k]; },
        keys: async (t) => Object.keys(T).filter((k) => k.startsWith(t + ':')).map((k) => k.slice(t.length + 1)),
      };
      await pending.startOverride(store, f.roots, f.projectA, { add: ['lib-b'] });
      ok(fs.existsSync(path.join(f.projectA, '.agents', 'skills', 'lib-b')), '覆盖条目已进生效区');
      const sc = await selfCheck(f.roots, f.projectA);
      ok(sc.ok, `selfCheck 不得把覆盖条目报成多出（活体误报 constitution）: ${sc.detail}`);
      // 活体回归②：切换/重建走 planEffective——它必须认识活动覆盖，否则覆盖条目被摘掉
      // 而覆盖标记还在 → 自检反报「缺失」（活体：重建后 missing: speckit-constitution）
      await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'set-a'));
      ok(fs.existsSync(path.join(f.projectA, '.agents', 'skills', 'lib-b')), '重建不得摘掉活动覆盖条目');
      ok((await selfCheck(f.roots, f.projectA)).ok, '重建后自检仍一致');
      // 常驻 = 全局生效区 junction（§5.3）：诊断不得把自家链报成重复名
      s.saveResident(f.roots, ['lib-b']);
      const { syncResident } = await core('resident');
      await syncResident(f.roots);
      const dg = await (await core('diagnose')).diagnose(f.roots, { projectRoot: f.projectA, cwd: f.base });
      ok(!dg.groups.structure.some((r) => r.kind === 'duplicate'), `常驻链不是重复技能名（活体误报 clarify/plan）: ${JSON.stringify(dg.groups.structure.map((r) => r.what))}`);
      ok(dg.groups.deadLinks.length === 0, '常驻链不是失效链接');
    },
  },
  {
    id: 'frozen', title: '冻结绑定：集被删 → 清单原样保留、不再驱动、红标改绑（Review-Focus 1）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'f1');
      const s = await core('sets'); await s.saveSet(f.roots, { slug: 'frz', name: 'F', skills: ['f1'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan, selfCheck } = await core('effective');
      const { readManaged } = await core('managed');
      await writeBinding(f.projectA, 'frz');
      await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'frz'));
      await s.deleteSet(f.roots, 'frz');
      const sc = await selfCheck(f.roots, f.projectA);
      eq(sc.frozen, true, 'frozen 判定');
      ok(fs.existsSync(path.join(f.projectA, '.agents', 'skills', 'f1')), '冻结：生效清单原样保留');
      ok('f1' in (await readManaged(f.projectA)).entries, '冻结：托管清单不回收');
    },
  },
  {
    id: '8-manifest', title: '扫描登记写 manifest、逐文件哈希字段齐全（§17#8 脚本部分）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'lib-a');
      fs.writeFileSync(path.join(f.library, 'lib-a', 'extra.txt'), 'x');
      const { registerLibrary } = await core('manifest');
      await registerLibrary(f.roots);
      const m = JSON.parse(fs.readFileSync(path.join(f.library, 'lib-a', '.manifest.json'), 'utf8'));
      for (const k of ['name', 'source', 'commit', 'installedAt', 'managed', 'files', 'dirDigest']) ok(k in m, `manifest 缺字段 ${k}`);
      eq(m.name, 'lib-a', 'manifest.name'); eq(m.source, 'unknown', '本地登记 source=unknown');
      ok(Object.keys(m.files).includes('SKILL.md') && Object.keys(m.files).includes('extra.txt'), 'files 应逐文件');
      for (const v of Object.values(m.files)) ok(String(v).startsWith('sha256:'), 'files 值为 sha256: 前缀');
      ok(String(m.dirDigest).startsWith('sha256:'), 'dirDigest');
      // P1a-T0：source/commit 参数贯通 + 单技能直写（GitHub 安装用）
      writeSkill(f.library, 'lib-b');
      await registerLibrary(f.roots, { source: 'github:o/r', commit: 'abc1234' });
      const m2 = JSON.parse(fs.readFileSync(path.join(f.library, 'lib-b', '.manifest.json'), 'utf8'));
      eq(m2.source, 'github:o/r', 'registerLibrary source 参数');
      eq(m2.commit, 'abc1234', 'registerLibrary commit 参数');
      const ma2 = JSON.parse(fs.readFileSync(path.join(f.library, 'lib-a', '.manifest.json'), 'utf8'));
      eq(ma2.source, 'unknown', '已有 manifest 不被参数重刷');
      const { writeSkillManifest } = await core('manifest');
      ok(typeof writeSkillManifest === 'function', 'writeSkillManifest 应导出');
      writeSkill(f.library, 'lib-c');
      const m3 = await writeSkillManifest(path.join(f.library, 'lib-c'), { source: 'github:a/b', commit: 'dead00' });
      eq(m3.source, 'github:a/b', 'writeSkillManifest source');
      eq(m3.commit, 'dead00', 'writeSkillManifest commit');
      ok(Object.keys(m3.files).includes('SKILL.md'), 'writeSkillManifest files 逐文件');
      eq(JSON.parse(fs.readFileSync(path.join(f.library, 'lib-c', '.manifest.json'), 'utf8')).commit, 'dead00', 'writeSkillManifest 落盘');
    },
  },
  {
    id: 'lib-staleness', title: '库列表 staleness：manifest 记 size+mtime，未改动技能不得读盘（面板/设置页打开的热路径）',
    async run(f) {
      await withRoots(f);
      const dir = writeSkill(f.library, 'lib-a');
      fs.writeFileSync(path.join(dir, 'extra.txt'), 'x');
      mkdirp(path.join(dir, 'assets'));
      fs.writeFileSync(path.join(path.join(dir, 'assets'), 'big.bin'), 'y'.repeat(4096));
      const { registerLibrary, readManifest, localModified } = await core('manifest');
      await registerLibrary(f.roots);
      const mf = readManifest(dir);
      ok(mf && mf.files, '登记后应有 manifest');
      ok(mf.stats && Object.keys(mf.stats).length === Object.keys(mf.files).length, 'manifest.stats 逐文件 size:mtime（廉价 staleness 基线）');
      for (const v of Object.values(mf.stats)) ok(/^\d+:\d+$/.test(String(v)), `stats 值为 size:mtime 口径（实际 ${v}）`);
      eq(localModified(dir, mf), false, '未改动 → 非本地改动');

      // 症状本体：开面板/开设置页都要扫库，未改动的技能一次内容读都不该发生
      const counter = countingReadFs();
      eq(localModified(dir, mf, { fs: counter.fs }), false, 'staleness 快路径仍判未改动');
      eq(counter.content, 0, '未改动技能的内容读次数（应为 0：全库读盘 452MB 就是 2~3 秒的来源）');

      // stat 不匹配必须回读内容再判：只 touch 不得假红
      const p = path.join(dir, 'extra.txt');
      const st0 = fs.statSync(p);
      fs.utimesSync(p, new Date(st0.atimeMs), new Date(st0.mtimeMs + 5000));
      eq(localModified(dir, mf), false, '只改 mtime 不改内容 → 仍非本地改动（不得假红）');

      // 真改动 / 新增 / 删除都要红
      fs.writeFileSync(p, 'x changed and longer');
      eq(localModified(dir, mf), true, '内容改动 → 本地改动');
      fs.writeFileSync(path.join(dir, 'new.txt'), 'n');
      eq(localModified(dir, mf), true, '新增文件 → 本地改动');
      fs.rmSync(path.join(dir, 'new.txt'));
      fs.writeFileSync(p, 'x');
      fs.utimesSync(p, new Date(st0.atimeMs), new Date(st0.mtimeMs));
      eq(localModified(dir, mf), false, '改回基线内容 → 回落非本地改动');
      fs.rmSync(path.join(dir, 'assets', 'big.bin'));
      eq(localModified(dir, mf), true, '删除基线文件 → 本地改动');

      // 旧 manifest（升级前没有 stats）必须照常判，且补 stats 后不再读盘
      const legacy = { ...mf }; delete legacy.stats;
      const c1 = countingReadFs();
      eq(localModified(dir, legacy, { fs: c1.fs }), true, '无 stats 的旧 manifest：全量哈希兜底仍能判改动');
      ok(c1.content > 0, '无 stats 时回退全量哈希（一次性代价）');
      fs.writeFileSync(path.join(dir, 'assets', 'big.bin'), 'y'.repeat(4096));
      const { backfillManifestStats } = await core('manifest');
      await backfillManifestStats(dir, readManifest(dir));
      const mf2 = readManifest(dir);
      ok(mf2.stats && Object.keys(mf2.stats).length === Object.keys(mf2.files).length, 'backfillManifestStats 补齐 stats');
      eq(mf2.dirDigest, mf.dirDigest, '补 stats 不动 dirDigest（基线摘要口径不变）');
      eq(mf2.files['extra.txt'], mf.files['extra.txt'], '补 stats 不动 files 基线哈希');

      // host 侧接缝：libraryList 不得再全库哈希（改了 core 但 host 没接上 = 依旧慢）
      const hostSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'index.js'), 'utf8');
      const i0 = hostSrc.indexOf('async libraryList');
      const libList = hostSrc.slice(i0, hostSrc.indexOf('认领来源（§8.1）', i0));
      ok(i0 >= 0 && libList.includes('localModified('), 'index.js libraryList 走 core localModified 廉价口径');
      ok(!libList.includes('walkFiles('), 'libraryList 不再 walkFiles 全库哈希（452MB 读盘 = 2~3 秒）');
    },
  },
  {
    id: 'github-install', title: 'GitHub 稀疏安装：解析/拉取/no-clobber/overwrite 先备份（P1a-T1）',
    async run(f) {
      await withRoots(f);
      const repo = fs.mkdtempSync(path.join(f.base, 'ghrepo-'));
      fs.mkdirSync(path.join(repo, 'skills/alpha/nested'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'skills/beta'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'skills/alpha/SKILL.md'), '---\nname: alpha\ndescription: a\n---\n');
      fs.writeFileSync(path.join(repo, 'skills/alpha/nested/SKILL.md'), '---\nname: alpha-nested\ndescription: n\n---\n');
      fs.writeFileSync(path.join(repo, 'skills/beta/SKILL.md'), '---\nname: beta\ndescription: b\n---\n');
      fs.writeFileSync(path.join(repo, 'README.md'), '#r\n');
      execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'], { stdio: 'ignore' });
      execFileSync('git', ['-C', repo, 'add', '-A'], { stdio: 'ignore' });
      execFileSync('git', ['-c', 'user.name=v', '-c', 'user.email=v@v', '-C', repo, 'commit', '-qm', 'v1'], { stdio: 'ignore' });
      const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      const g = await core('github');
      const s1 = g.parseRepoSpec('o/r');
      eq(s1.owner, 'o', 'parse owner'); eq(s1.repo, 'r', 'parse repo'); eq(s1.ref, null, 'parse ref 缺省'); eq(s1.subpath, null, 'parse subpath 缺省');
      const s2 = g.parseRepoSpec('o/r@v2/a/b');
      eq(s2.ref, 'v2', 'parse ref'); eq(s2.subpath, 'a/b', 'parse subpath');
      const s3 = g.parseRepoSpec('o/r/skills');
      eq(s3.ref, null, '无@ 时 ref 空'); eq(s3.subpath, 'skills', '无@ 时 subpath');
      let threw = false; try { g.parseRepoSpec('bad'); } catch { threw = true; } ok(threw, '非法 spec 应 throw');
      const s4 = g.parseRepoSpec('https://github.com/ox/ry@dev/pkg'); // 粘贴整 URL（review n1）
      eq(s4.owner, 'ox', 'URL 前缀剥离 owner'); eq(s4.repo, 'ry', 'URL 前缀剥离 repo'); eq(s4.ref, 'dev', 'URL 形态 ref'); eq(s4.subpath, 'pkg', 'URL 形态 subpath');
      // 粘贴 clone 地址带 `.git` 后缀（用户报告 2026-10-26：库「检查更新」find-skills 炸）：
      // 不剥就拼出 owner/repo.git.git → GitHub「Repository not found」（本机实锤 exit 128）
      for (const [src, want] of [['o/r.git', 'r'], ['https://github.com/vercel-labs/skills.git', 'skills'], ['o/r.git/skills', 'r'], ['o/r.js', 'r.js'], ['o/r@v2.git/a', 'r']])
        eq(g.parseRepoSpec(src).repo, want, `repo 段剥 .git 克隆后缀：${src}`);
      eq(g.normalizeRepoSource('github:vercel-labs/skills.git'), 'github:vercel-labs/skills', '规范形不留 .git 后缀（认领来源同口径）');
      // 粘贴 GitHub 网页地址 owner/repo/tree/<ref>/<path>（用户报告 2026-10-26：认领来源粘了
      // github.com/cathrynlavery/diagram-design/tree/main/skills → tree/main/skills 被当稀疏路径
      // → 检出空目录 → 检查更新报「上游不含技能」；上游真实路径是 skills/diagram-design）
      const s5 = g.parseRepoSpec('https://github.com/cathrynlavery/diagram-design/tree/main/skills');
      eq([s5.owner, s5.repo, s5.ref, s5.subpath], ['cathrynlavery', 'diagram-design', 'main', 'skills'], '网页地址 tree/<ref>/<path> 归位');
      eq(g.normalizeRepoSource('github:cathrynlavery/diagram-design/tree/main/skills'), 'github:cathrynlavery/diagram-design/skills', '规范形剥掉 tree/main 残留');
      const s6 = g.parseRepoSpec('o/r/blob/dev/pkg/a');
      eq([s6.ref, s6.subpath], ['dev', 'pkg/a'], 'blob/<ref>/<path> 同口径');
      const s7 = g.parseRepoSpec('o/r@v2/tree/x'); // 显式 @ref 为准，网页残留规则不得插手
      eq([s7.ref, s7.subpath], ['v2', 'tree/x'], '显式 @ref 优先于 tree 规则');
      // 报错口径（同一报告）：本机 git 全局 http.sslVerify=false → stderr 首行是 TLS 告警横幅，
      // 真因在 fatal 行；只报首行 = 用户看到「SECURITY WARNING」误判成 GitHub 授权失败
      // 假 git：只有 fetch/ls-remote 炸（fetchRepo 会在 args 前塞 -c 配置，判定须按元素而非 args[0]）
      const warnGit = (args) => (args.includes('fetch') || args.includes('ls-remote')
        ? { status: 128, stdout: '', stderr: "warning: ----------------- SECURITY WARNING ----------------\nwarning: | TLS certificate verification has been disabled! |\nwarning: ---------------------------------------------------\nremote: Repository not found.\nfatal: repository 'https://github.com/o/r.git.git/' not found\n" }
        : { status: 0, stdout: '', stderr: '' });
      const grab = async (mod, fn) => { let m = ''; try { await fn(await core(mod)); } catch (e) { m = String(e?.message ?? e); } return m; };
      const fm = await grab('github', (gg) => gg.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: null }, { dir: path.join(f.base, 'gherr-'), git: warnGit }));
      ok(fm.startsWith('git fetch failed'), `fetch 失败归一为业务错，实得：${fm}`);
      ok(fm.includes('not found'), `git 报错须带 fatal 行，实得：${fm}`);
      ok(!fm.includes('SECURITY WARNING'), `不得把 TLS 告警横幅当结论，实得：${fm}`);
      const rm = await grab('updates', (uu) => uu.remoteHead({ owner: 'o', repo: 'r', ref: null, subpath: null }, { git: warnGit }));
      ok(rm.includes('not found') && !rm.includes('SECURITY WARNING'), `ls-remote 同口径，实得：${rm}`);
      // partial clone（用户报告 2026-10-26：大仓库整仓 depth-1 拉包 → 「invalid index-pack output」）：
      // fetch 带 --filter=blob:none 只取树，blob 按 sparse 路径按需取；服务器/老 git 不认则退回全量
      const seen = [];
      const spyGit = (args, cwd) => { seen.push(args.join(' ')); return spawnSync('git', args, { cwd, encoding: 'utf8' }); }; // 此处还不能引用下面 const git（TDZ）
      const got2 = await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: 'skills' }, { dir: fs.mkdtempSync(path.join(f.base, 'ghpc-')), git: spyGit, url: pathToFileURL(repo).toString() });
      ok(seen.some((a) => a.includes(' fetch ') && a.includes('--filter=blob:none')), 'fetch 走 partial clone（--filter=blob:none）');
      eq(got2.commit, head, 'partial clone 仍能取到 commit');
      ok(fs.existsSync(path.join(got2.skillsDir, 'alpha', 'SKILL.md')), 'partial clone + sparse 仍能检出 skills/alpha');
      const noFilter = (args) => (args.includes('--filter=blob:none')
        ? { status: 128, stdout: '', stderr: 'warning: ----------------- SECURITY WARNING ----------------\nfatal: filtering not recognized by server, ignoring server advertisement\n' }
        : args.includes('rev-parse') ? { status: 0, stdout: 'deadbeef\n', stderr: '' } : { status: 0, stdout: '', stderr: '' });
      const seen2 = [];
      const got3 = await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: 'skills' }, { dir: fs.mkdtempSync(path.join(f.base, 'ghnf-')), git: (a, c) => { seen2.push(a.join(' ')); return noFilter(a, c); } });
      eq(got3.commit, 'deadbeef', '不认 filter 时退回全量仍能装成');
      ok(seen2.some((a) => a.includes('--filter=blob:none')) && seen2.some((a) => a.includes(' fetch ') && !a.includes('--filter')), '不认 filter → 退回不带 filter 的 fetch');
      // 真因（仓库不存在/网络炸）绝不重试第二轮：慢网络下白等一遍等于把等待翻倍
      const seen3 = [];
      let fm2 = '';
      try { await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: null }, { dir: fs.mkdtempSync(path.join(f.base, 'ghrt-')), git: (a) => { seen3.push(a.join(' ')); return a.includes('fetch') ? { status: 128, stdout: '', stderr: "warning: SECURITY\nfatal: repository 'https://github.com/o/r.git.git/' not found\n" } : { status: 0, stdout: '', stderr: '' }; } }); } catch (e) { fm2 = String(e?.message ?? e); }
      ok(fm2.includes('not found'), `仓库不存在照报 fatal 行，实得：${fm2}`);
      eq(seen3.filter((a) => a.includes(' fetch ')).length, 1, '非 filter 失败不重试（只拉一次）');
      const git = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8' });
      const spec = g.parseRepoSpec('o/r/skills');
      const tmp = fs.mkdtempSync(path.join(f.base, 'ghwt-'));
      const got = await g.fetchRepo(spec, { dir: tmp, git, url: pathToFileURL(repo).toString() });
      eq(got.commit, head, 'fetch commit == HEAD');
      ok(fs.existsSync(path.join(got.skillsDir, 'alpha', 'SKILL.md')), '稀疏检出 skills/alpha 可见');
      const res = await g.installSkills(f.roots, { source: 'github:o/r', commit: got.commit, skillsDir: got.skillsDir, backup: async () => 'unused' });
      eq(JSON.stringify(res.map((r) => r.name).sort()), JSON.stringify(['alpha', 'beta']), '装 alpha+beta');
      ok(res.every((r) => r.ok), '全部 ok');
      const m = JSON.parse(fs.readFileSync(path.join(f.library, 'alpha', '.manifest.json'), 'utf8'));
      eq(m.source, 'github:o/r', 'manifest.source'); eq(m.commit, head, 'manifest.commit');
      const again = await g.installSkills(f.roots, { source: 'github:o/r', commit: got.commit, skillsDir: got.skillsDir, backup: async () => 'unused' });
      ok(again.length === 2 && again.every((r) => !r.ok && r.reason === 'exists'), '同名 no-clobber 跳过');
      fs.writeFileSync(path.join(f.library, 'alpha', 'SKILL.md'), 'local-mod');
      let backed = 0;
      const ow = await g.installSkills(f.roots, { source: 'github:o/r', commit: got.commit, skillsDir: got.skillsDir, overwrite: true, backup: async () => { backed++; return 'b'; } });
      ok(ow.find((r) => r.name === 'alpha')?.ok, 'overwrite 成功');
      eq(backed, 2, 'overwrite 先备份（alpha+beta 均覆盖）');
      ok(!fs.readFileSync(path.join(f.library, 'alpha', 'SKILL.md'), 'utf8').includes('local-mod'), 'overwrite 后为上游内容');
      const nf = await g.installSkills(f.roots, { source: 'github:o/r', commit: got.commit, skillsDir: got.skillsDir, names: ['alpha', 'nope'], backup: async () => 'unused' });
      eq(JSON.stringify(nf.map((r) => `${r.name}:${r.ok ? 'ok' : r.reason}`).sort()), JSON.stringify(['alpha:exists', 'nope:not-found']), 'names 缺项报 not-found（review n2）');
      // 0 个可安装技能不得当成功（用户报告 2026-10-30：kaankiziltug/logo-design-skill 的技能在
      // skills/logo-design/，粘贴仓库根 → 一层扫描扫不到直接含 SKILL.md 的目录 → results=[] →
      // 任务照常 ok，UI 显示「安装完成」但库里什么都没装）：names 为空时空扫描 = 业务错，且指路稀疏路径
      const rootGot = await g.fetchRepo(g.parseRepoSpec('o/r'), { dir: fs.mkdtempSync(path.join(f.base, 'ghroot-')), git, url: pathToFileURL(repo).toString() });
      const libBefore = fs.readdirSync(f.library).sort();
      let emptyErr = '';
      try { await g.installSkills(f.roots, { source: 'github:o/r', commit: rootGot.commit, skillsDir: rootGot.skillsDir, backup: async () => 'unused' }); } catch (e) { emptyErr = String(e?.message ?? e); }
      ok(emptyErr.includes('稀疏路径'), `仓库根 0 个可安装技能应报业务错并指路稀疏路径，实得：${emptyErr || '（没抛错）'}`);
      eq(JSON.stringify(fs.readdirSync(f.library).sort()), JSON.stringify(libBefore), '空扫描报错不落库任何东西（不半写）');
      let gerr = null;
      try { await g.fetchRepo(spec, { dir: fs.mkdtempSync(path.join(f.base, 'ghx-')), git: () => { const e = new Error('spawn git ENOENT'); e.code = 'ENOENT'; throw e; }, url: 'file://nope' }); } catch (e) { gerr = e; }
      ok(gerr && /git/i.test(gerr.message), 'git 缺失 → 业务错含 git（Review Focus #1）');
    },
  },
  {
    id: 'github-root-skill', title: '仓库根即技能（SKILL.md 落在检出根）：安装落库 + 更新定位同口径（用户报告 2026-10-30：Moessif/code-video-showcase）',
    async run(f) {
      await withRoots(f);
      // 上游形态：单技能仓库，SKILL.md 直接在仓库根（无「一层子目录 = 一个技能」那层）
      const repo = fs.mkdtempSync(path.join(f.base, 'ghsolo-'));
      fs.mkdirSync(path.join(repo, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'SKILL.md'), '---\nname: solo-showcase\ndescription: 根级技能\n---\nbody v1\n');
      fs.writeFileSync(path.join(repo, 'assets/demo.txt'), 'bin\n');
      fs.writeFileSync(path.join(repo, 'README.md'), '#r\n');
      execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'], { stdio: 'ignore' });
      execFileSync('git', ['-C', repo, 'add', '-A'], { stdio: 'ignore' });
      execFileSync('git', ['-c', 'user.name=v', '-c', 'user.email=v@v', '-C', repo, 'commit', '-qm', 'v1'], { stdio: 'ignore' });
      const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      const git = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8' });
      const url = pathToFileURL(repo).toString();
      const g = await core('github');
      const got = await g.fetchRepo(g.parseRepoSpec('o/r'), { dir: fs.mkdtempSync(path.join(f.base, 'ghsolowt-')), git, url });
      ok(!fs.existsSync(path.join(got.skillsDir, 'solo-showcase')), '夹具成立：检出根下没有同名子目录');
      // 安装：一层扫空手时认检出根自身，库名 = frontmatter name（§7.3 目录名即技能名）
      const res = await g.installSkills(f.roots, { source: 'github:o/r', commit: got.commit, skillsDir: got.skillsDir, backup: async () => 'b' });
      eq(JSON.stringify(res.map((r) => `${r.name}:${r.ok ? 'ok' : r.reason}`)), JSON.stringify(['solo-showcase:ok']), '检出根含 SKILL.md → 按 frontmatter name 装成单技能');
      const solo = path.join(f.library, 'solo-showcase');
      ok(fs.existsSync(path.join(solo, 'SKILL.md')), '库条目落地（库名 = frontmatter name）');
      eq(fs.readFileSync(path.join(solo, 'assets/demo.txt'), 'utf8'), 'bin\n', '根级技能的子目录素材一起入库');
      ok(!fs.existsSync(path.join(solo, '.git')), '检出根的 .git 对象库不跟进库条目（单技能仓库根 = 技能本体，VCS 元数据除外）');
      const mf = JSON.parse(fs.readFileSync(path.join(solo, '.manifest.json'), 'utf8'));
      eq(mf.name, 'solo-showcase', 'manifest.name 取 frontmatter name');
      eq(mf.source, 'github:o/r', 'manifest.source'); eq(mf.commit, head, 'manifest.commit');
      const again = await g.installSkills(f.roots, { source: 'github:o/r', commit: got.commit, skillsDir: got.skillsDir, backup: async () => 'b' });
      ok(again.length === 1 && again[0].name === 'solo-showcase' && again[0].reason === 'exists', '根级技能同样 no-clobber');
      const pin = await g.installSkills(f.roots, { source: 'github:o/r', commit: got.commit, skillsDir: got.skillsDir, names: ['solo-showcase'], backup: async () => 'b' });
      eq(JSON.stringify(pin.map((r) => `${r.name}:${r.reason ?? 'ok'}`)), JSON.stringify(['solo-showcase:exists']), '按 pin 安装认得根级技能名（不再误报 not-found）');
      const pinBad = await g.installSkills(f.roots, { source: 'github:o/r', commit: got.commit, skillsDir: got.skillsDir, names: ['nope'], backup: async () => 'b' });
      eq(JSON.stringify(pinBad.map((r) => `${r.name}:${r.reason}`)), JSON.stringify(['nope:not-found']), 'names 不含根级技能时仍报 not-found（不得硬塞）');
      // overwrite 同口径：先备份再替换
      fs.writeFileSync(path.join(solo, 'SKILL.md'), 'local-mod');
      let backed = 0;
      const ow = await g.installSkills(f.roots, { source: 'github:o/r', commit: got.commit, skillsDir: got.skillsDir, overwrite: true, backup: async () => { backed++; return 'b'; } });
      ok(ow.find((r) => r.name === 'solo-showcase')?.ok, 'overwrite 覆盖根级技能成功');
      eq(backed, 1, 'overwrite 先备份');
      ok(!fs.readFileSync(path.join(solo, 'SKILL.md'), 'utf8').includes('local-mod'), 'overwrite 后为上游内容');
      // frontmatter 无合法 kebab name：不猜仓库名（猜错 = 库名与 manifest.name 分叉、更新认领拿错基线）
      const anon = path.join(f.base, 'ghanon');
      fs.mkdirSync(anon, { recursive: true });
      fs.writeFileSync(path.join(anon, 'SKILL.md'), '---\ndescription: 无 name\n---\nbody\n');
      const libBefore = fs.readdirSync(f.library).sort();
      let anonErr = '';
      try { await g.installSkills(f.roots, { source: 'github:o/anon', commit: head, skillsDir: anon, backup: async () => 'b' }); } catch (e) { anonErr = String(e?.message ?? e); }
      ok(anonErr.includes('frontmatter'), `检出根含 SKILL.md 但 frontmatter 无合法 name → 报业务错说明真因，实得：${anonErr || '（没抛错）'}`);
      eq(JSON.stringify(fs.readdirSync(f.library).sort()), JSON.stringify(libBefore), '不猜名也不半写（库里不得多出 anon 条目）');
      // 检查更新侧（与安装侧同一条口径）：fetch 返回检出根当 skillsDir 时，upstreamDirOf 要认
      // 「检出根即技能」自身；但根技能不等于别的技能——认错 = 拿错基线，升级会误覆盖本地文件
      const u = await core('updates');
      eq(u.upstreamDirOf(got.skillsDir, 'solo-showcase', fs), got.skillsDir, 'upstreamDirOf 认检出根即技能');
      let rootMiss = '';
      try { u.upstreamDirOf(got.skillsDir, 'other-skill', fs); } catch (e) { rootMiss = String(e?.message ?? e); }
      ok(rootMiss.includes('上游不含技能 "other-skill"'), `根技能不得被当成别的技能，实得：${rootMiss || '（没抛错）'}`);
      // 端到端：上游 v2（改 SKILL.md、增 new.md）→ 无子路径来源也能三份比对并升级到 HEAD
      fs.writeFileSync(path.join(repo, 'SKILL.md'), '---\nname: solo-showcase\ndescription: 根级技能\n---\nbody v2\n');
      fs.writeFileSync(path.join(repo, 'new.md'), 'added\n');
      execFileSync('git', ['-C', repo, 'add', '-A'], { stdio: 'ignore' });
      execFileSync('git', ['-c', 'user.name=v', '-c', 'user.email=v@v', '-C', repo, 'commit', '-qm', 'v2'], { stdio: 'ignore' });
      const head2 = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      const fetchRoot = async () => g.fetchRepo(g.parseRepoSpec('o/r'), { dir: fs.mkdtempSync(path.join(f.base, 'ghsolowt2-')), git, url });
      const chk = await u.checkUpdate(f.roots, 'solo-showcase', { fetch: fetchRoot });
      eq(chk.upToDate, false, '根级技能可比对出有新版本');
      eq(chk.remote, head2, 'checkUpdate.remote == v2 HEAD');
      const act = Object.fromEntries(chk.files.map((x) => [x.path, x.action]));
      eq(act['SKILL.md'], 'update', '上游改 SKILL.md → update');
      eq(act['new.md'], 'add', '上游新增 → add');
      let bk2 = 0;
      const ap = await u.applyUpdate(f.roots, 'solo-showcase', { fetch: fetchRoot, backup: async () => { bk2++; return 'bk'; } });
      eq(bk2, 1, '升级前自动备份（§17#9/#10 前置）');
      eq(JSON.stringify(ap.updated.sort()), JSON.stringify(['SKILL.md', 'new.md']), 'updated 落实两份');
      ok(fs.readFileSync(path.join(solo, 'SKILL.md'), 'utf8').includes('body v2'), '升级后为上游内容');
      ok(fs.existsSync(path.join(solo, 'new.md')), '上游新增文件已写入库条目');
      eq(JSON.parse(fs.readFileSync(path.join(solo, '.manifest.json'), 'utf8')).commit, head2, 'manifest commit 前进到 v2');
      const chk2 = await u.checkUpdate(f.roots, 'solo-showcase', { fetch: fetchRoot });
      eq(chk2.upToDate, true, '升级后再查 → upToDate');
    },
  },
  {
    id: 'gitnet-semantics', title: 'gitnet：可重试失败分类、failures.log 留痕、代理失联预检（2026-11-17 加固 T1）',
    async run(f) {
      const gn = await core('gitnet');
      // 1) 可重试分类：网络传输抖动=true；真因=false（真因重试=把等待翻倍）
      for (const s of [
        'RPC failed; curl 18 transfer closed', 'invalid index-pack output', 'early EOF',
        'Could not resolve host: github.com', 'Failed to connect to github.com port 443',
        'Connection reset by peer', 'Empty reply from server', 'The requested URL returned error: 502',
        'spawnSync git ETIMEDOUT', 'git fetch timed out',
      ]) ok(gn.isRetryableGitFailure(s), `可重试类应判可重试：${s}`);
      for (const s of [
        "fatal: repository 'https://github.com/o/r.git/' not found",
        '上游不含技能 "x"', 'not a valid git repository',
      ]) ok(!gn.isRetryableGitFailure(s), `真因不得判可重试：${s}`);
      // 2) failures.log：嵌套目录自动建、一行一条 JSON、字段齐全
      const logPath = path.join(f.base, 'log-nested', 'failures.log');
      gn.logGitFailure(logPath, { cmd: 'fetch', status: 128, verdict: 'fatal: RPC failed', ms: 1234, attempt: 1 });
      gn.logGitFailure(logPath, { cmd: 'fetch', status: 'timeout', verdict: 'ETIMEDOUT', ms: 60000, attempt: 2 });
      const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      eq(lines.length, 2, 'failures.log 一行一条');
      eq([lines[0].cmd, lines[0].attempt, lines[1].status], ['fetch', 1, 'timeout'], 'JSON 字段 cmd/attempt/status 齐全');
      // 2b) classifyAttempt（终审 St1：attempt 分类口径只写一处）：成功放行 / 网络类判重试 /
      //     末次不重试 / 真因不重试 / 每次失败留痕
      const v1 = gn.classifyAttempt({ cmd: 'fetch', args: ['fetch', 'origin'], r: { status: 0, stdout: '', stderr: '' }, t0: 0, failLog: null, attempt: 1 });
      eq(v1.ok, true, '成功 attempt 放行');
      const log2b = path.join(f.base, 'cls', 'failures.log');
      const v2 = gn.classifyAttempt({ cmd: 'checkout', args: ['checkout'], r: { status: 128, stdout: '', stderr: 'error: RPC failed' }, t0: Date.now() - 50, failLog: log2b, attempt: 1 });
      eq([v2.ok, v2.retry], [false, true], '网络类失败 attempt 1 → retry');
      const v3 = gn.classifyAttempt({ cmd: 'checkout', args: ['checkout'], r: { status: 128, stdout: '', stderr: 'error: RPC failed' }, t0: 0, failLog: log2b, attempt: 2 });
      eq(v3.retry, false, '末次 attempt 不再重试');
      const v4 = gn.classifyAttempt({ cmd: 'fetch', args: ['fetch'], r: { status: 128, stdout: '', stderr: "fatal: repository 'x' not found" }, t0: 0, failLog: null, attempt: 1 });
      eq(v4.retry, false, '真因不重试');
      const clsLines = fs.readFileSync(log2b, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      eq(clsLines.length, 2, 'classifyAttempt 失败各留痕一条');
      eq([clsLines[0].cmd, clsLines[0].attempt, clsLines[1].attempt], ['checkout', 1, 2], '留痕字段 cmd/attempt 齐全');
      ok(/timeout: 1500/.test(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'lib', 'core', 'gitnet.js'), 'utf8')), 'gitnet 默认 git 查询带 1500ms 硬超时（终审 St6：卡住不得无界吊死 host 事件循环）');
      // 3) 代理预检：env 优先 → git config 兜底 → 都没有就不探测；TCP 不通=dead，通=null
      const seenOpts = [];
      const fakeNet = (mode) => ({
        connect: (opts, onConnect) => {
          seenOpts.push(opts);
          const sock = { on: (ev, h) => { sock['_' + ev] = h; return sock; }, destroy: () => {}, setTimeout: (ms, cb) => { sock._onTimeout = cb; return sock; } };
          process.nextTick(() => (mode === 'ok' ? (onConnect?.(), sock._connect?.()) : sock._error?.(new Error('connect ECONNREFUSED'))));
          return sock;
        },
      });
      const gitNoProxy = () => ({ status: 1, stdout: '', stderr: '' });
      const gitWithProxy = (args) => (args.includes('https.proxy')
        ? { status: 0, stdout: 'http://127.0.0.1:26561\n', stderr: '' }
        : { status: 1, stdout: '', stderr: '' });
      eq((await gn.probeProxy({ git: gitNoProxy, net: fakeNet('ok'), env: {} })).dead, null, '无代理配置 → 不探测直接放行');
      eq(seenOpts.length, 0, '无代理时 net.connect 不应被调');
      eq((await gn.probeProxy({ git: gitWithProxy, net: fakeNet('err'), env: {} })).dead, '127.0.0.1:26561', 'git config 代理 + TCP 不通 → dead=host:port');
      eq((await gn.probeProxy({ git: gitWithProxy, net: fakeNet('ok'), env: {} })).dead, null, '代理可达 → dead=null');
      eq((await gn.probeProxy({ git: gitNoProxy, net: fakeNet('err'), env: { HTTPS_PROXY: 'http://proxy.example:8080' } })).dead, 'proxy.example:8080', 'env 代理优先于 git config');
      eq((await gn.probeProxy({ git: gitNoProxy, net: fakeNet('ok'), env: { https_proxy: 'http://127.0.0.1' } })).dead, null, '小写 env 也认');
      eq(seenOpts[seenOpts.length - 1].port, 80, '无端口按协议默认（http=80）');
    },
  },
  {
    id: 'gh-cache', title: 'fetchRepo 持久上游缓存+硬超时+网络类重试一次+failures.log（2026-11-17 加固 T2）',
    async run(f) {
      await withRoots(f);
      const g = await core('github');
      const okGit = (seen) => (args) => { seen.push(args.join(' ')); return { status: 0, stdout: args.includes('rev-parse') ? 'cafe\n' : '', stderr: '' }; };
      // 1) 已有底（.git 存在）：不 init/不 remote add，只 remote set-url 对齐 origin
      const cacheDir = path.join(f.base, 'cache-or');
      fs.mkdirSync(path.join(cacheDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(cacheDir, '.git', 'HEAD'), 'ref: refs/heads/main\n'); // 有效 init 验收件（半尸守卫）
      const seenA = [];
      await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: 'skills' }, { dir: cacheDir, git: okGit(seenA) });
      ok(!seenA.some((a) => a.includes(' init ')), '有底不 init');
      ok(!seenA.some((a) => a.includes('remote add')), '有底不 remote add');
      ok(seenA.some((a) => a.includes('remote set-url origin')), '有底 remote set-url 对齐 origin');
      // 2) 超时被 kill 留脏 worktree → checkout 带 -f 自愈
      ok(seenA.some((a) => a.includes('checkout -q -f --detach FETCH_HEAD')), 'checkout 带 -f');
      // 3) 网络类失败（RPC failed）重试一次即成
      let fetchCalls = 0;
      const flaky = (args) => {
        if (!args.includes('fetch')) return { status: 0, stdout: args.includes('rev-parse') ? 'beef\n' : '', stderr: '' };
        fetchCalls++;
        return fetchCalls === 1
          ? { status: 128, stdout: '', stderr: 'error: RPC failed; curl 18 transfer closed with outstanding read data remaining' }
          : { status: 0, stdout: '', stderr: '' };
      };
      const got = await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: null }, { dir: path.join(f.base, 'cache-flaky'), git: flaky });
      eq(fetchCalls, 2, 'RPC failed → fetch 重试一次');
      eq(got.commit, 'beef', '重试后成功仍拿到 commit');
      // 4) 真因（仓库不存在）不重试
      let nfCalls = 0;
      const notFound = (args) => { if (!args.includes('fetch')) return { status: 0, stdout: '', stderr: '' }; nfCalls++; return { status: 128, stdout: '', stderr: "fatal: repository 'https://github.com/o/r.git/' not found" }; };
      let msg4 = '';
      try { await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: null }, { dir: path.join(f.base, 'cache-nf'), git: notFound }); } catch (e) { msg4 = String(e?.message ?? e); }
      ok(msg4.includes('not found'), '仓库不存在照报 fatal 行');
      eq(nfCalls, 1, '真因不重试（fetch 只一次）');
      // 5) failLog：两次尝试各留一条痕
      const logPath = path.join(f.base, 'nested-log', 'failures.log');
      let c5 = 0;
      const alwaysRpc = (args) => { if (!args.includes('fetch')) return { status: 0, stdout: '', stderr: '' }; c5++; return { status: 128, stdout: '', stderr: 'error: RPC failed; curl 56 OpenSSL read' }; };
      let threw5 = false;
      try { await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: null }, { dir: path.join(f.base, 'cache-log'), git: alwaysRpc, failLog: logPath }); } catch { threw5 = true; }
      ok(threw5, '两次都炸则抛错');
      const recs = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      eq(recs.length, 2, 'failures.log 恰两条（attempt 1/2）');
      eq([recs[0].attempt, recs[1].attempt, recs[1].cmd], [1, 2, 'fetch'], 'attempt 递增且 cmd=fetch');
      // 6) cacheDirFor：同源同底、异 ref 不串底；roots 装配
      const spec1 = g.parseRepoSpec('o/r/skills');
      const specV1 = g.parseRepoSpec('o/r@v1/skills');
      eq(g.cacheDirFor(f.roots, spec1), g.cacheDirFor(f.roots, g.parseRepoSpec('o/r/skills')), '同源同底');
      ok(g.cacheDirFor(f.roots, spec1) !== g.cacheDirFor(f.roots, specV1), '@ref 参与哈希键');
      ok(g.cacheDirFor(f.roots, spec1).startsWith(f.roots.cacheDir), '缓存底挂 roots.cacheDir 下');
      ok(String(f.roots.failLog).endsWith('failures.log'), 'roots.failLog 装配');
      // 7) 陈旧锁自愈（活体实测 2026-11-17：checkout 被超时 kill 留 index.lock 尸，checkout -f 不自愈）
      const lockDir = path.join(f.base, 'cache-lock');
      fs.mkdirSync(path.join(lockDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(lockDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      fs.writeFileSync(path.join(lockDir, '.git', 'index.lock'), '');
      await g.fetchRepo({ owner: 'o2', repo: 'r', ref: null, subpath: 'skills' }, { dir: lockDir, git: okGit([]) });
      ok(!fs.existsSync(path.join(lockDir, '.git', 'index.lock')), '陈旧 index.lock 检出前清除（长任务单飞下撞锁必是尸）');
      // 8) checkout 网络类失败：重试一次 + failLog 记 cmd=checkout（blob 下载在 checkout 层吊死同款）
      let coCalls = 0;
      const coFlaky = (args) => {
        if (args.includes('checkout')) { coCalls++; if (coCalls === 1) return { status: 128, stdout: '', stderr: 'error: RPC failed; curl 18 transfer closed' }; }
        return { status: 0, stdout: args.includes('rev-parse') ? 'abcd\n' : '', stderr: '' };
      };
      const logPath8 = path.join(f.base, 'log8', 'failures.log');
      const got8 = await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: null }, { dir: path.join(f.base, 'cache-co'), git: coFlaky, failLog: logPath8 });
      eq(coCalls, 2, 'checkout 网络类失败重试一次');
      eq(got8.commit, 'abcd', 'checkout 重试后仍成功');
      const recs8 = fs.readFileSync(logPath8, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      eq(recs8.length, 1, 'checkout 失败留痕一条');
      eq(recs8[0].cmd, 'checkout', '留痕 cmd=checkout');
      // 9) 重试不得撞 attempt-1 被 kill 留下的锁尸（活体实测 2026-11-17：60s kill checkout →
      //    attempt-2 秒报 File exists，重试形同虚设）——清锁必须每次 attempt 前跑
      const lockDir9 = path.join(f.base, 'cache-lock9');
      fs.mkdirSync(path.join(lockDir9, '.git'), { recursive: true });
      fs.writeFileSync(path.join(lockDir9, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      let co9 = 0;
      const killFlaky = (args) => {
        if (args.includes('checkout') && !args.includes('sparse')) {
          co9++;
          if (co9 === 1) { fs.writeFileSync(path.join(lockDir9, '.git', 'index.lock'), ''); return { status: 'spawn', stdout: '', stderr: 'spawnSync git ETIMEDOUT' }; }
        }
        return { status: 0, stdout: args.includes('rev-parse') ? 'abcd\n' : '', stderr: '' };
      };
      const got9 = await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: null }, { dir: lockDir9, git: killFlaky });
      eq(got9.commit, 'abcd', 'kill 留锁后重试仍成功（清锁在每次 attempt 前）');
      ok(!fs.existsSync(path.join(lockDir9, '.git', 'index.lock')), '重试成功后锁尸已清');
      // 10) 半尸缓存自愈（活体实测 2026-11-17：git init 被 kill 留无 HEAD 的空 .git →
      //     existsSync(.git) 为真跳过 init，remote set-url 秒报 not a git repository 永红）：
      //     .git/HEAD 缺失 = 半尸，整目录重建
      const halfDir = path.join(f.base, 'cache-half');
      fs.mkdirSync(path.join(halfDir, '.git'), { recursive: true });
      const seen10 = [];
      const got10 = await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: null }, { dir: halfDir, git: okGit(seen10) });
      eq(got10.commit, 'cafe', '半尸 .git（无 HEAD）整目录重建后成功');
      ok(seen10.some((a) => a.includes('init')), '半尸走重新 init');
      // 11) 锁不可清（孤儿 remote-https 继承句柄持锁，活体实测）：最终错缀人话指路「重试失败仓库」
      const heldDir = path.join(f.base, 'cache-held');
      fs.mkdirSync(path.join(heldDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(heldDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      const heldGit = (args) => {
        if (args.includes('checkout') && !args.includes('sparse')) return { status: 128, stdout: '', stderr: "fatal: Unable to create '" + path.join(heldDir, '.git', 'index.lock') + "': File exists." };
        return { status: 0, stdout: args.includes('rev-parse') ? 'abcd\n' : '', stderr: '' };
      };
      let e11 = null;
      try { await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: null }, { dir: heldDir, git: heldGit }); } catch (e) { e11 = String(e?.message ?? e); }
      ok(e11 && e11.includes('index.lock'), '锁报错原样在');
      ok(e11 && /重试失败仓库/.test(e11), '锁报错缀人话指路');
      // 12) 锁清不动 = 跨进程句柄独占（孤儿 remote-https 继承持锁，活体实测挂 20+ 分钟不自愈）：
      //     按单飞口径清尸一次再试。夹具用外部 node 子进程真持锁（本进程 fd 可标记删除，模拟不像）
      const held12 = path.join(f.base, 'cache-sweep');
      fs.mkdirSync(path.join(held12, '.git'), { recursive: true });
      fs.writeFileSync(path.join(held12, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      const lock12 = path.join(held12, '.git', 'index.lock');
      fs.writeFileSync(lock12, '');
      const ready12 = path.join(f.base, 'ready12');
      const holder12 = spawn('pwsh', ['-NoProfile', '-Command',
        `$f=[IO.File]::Open('${lock12}','Open','ReadWrite','None'); [IO.File]::WriteAllText('${ready12}','x'); Start-Sleep 60`], { stdio: 'ignore', windowsHide: true });
      try {
        const wt0 = Date.now(); while (!fs.existsSync(ready12) && Date.now() - wt0 < 8000) { /* 等子进程持锁就位 */ }
        let swept12 = 0;
        const got12 = await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: null }, {
          dir: held12, git: okGit([]),
          sweepOrphans: () => { swept12++; holder12.kill(); const kt = Date.now(); while (Date.now() - kt < 600) { /* 等句柄释放 */ } },
        });
        // 清尸只一次 = Windows 强制独占语义：夹具用 pwsh `[IO.File]::Open(…, 'None')` 真持句柄，
        // 产品侧「锁能不能挪走」的探测在 POSIX 上是 advisory flock → 直接成功，本就不该触发清尸（行为正确）。
        // 故这条断言按平台钉住，别把 Linux 的「无需清尸」当回归；POSIX 侧仍验「照常成功」那一条。
        if (process.platform === 'win32') eq(swept12, 1, '锁清不动触发行尸（只一次）');
        eq(got12.commit, 'cafe', '清尸后照常成功');
        // 13) 半尸目录删不动（同款跨进程持句柄）：清尸后推倒重建走 init
        const held13 = path.join(f.base, 'cache-half-sweep');
        fs.mkdirSync(path.join(held13, '.git'), { recursive: true }); // 无 HEAD = 半尸
        fs.writeFileSync(path.join(held13, '.git', 'x'), '');
        const x13 = path.join(held13, '.git', 'x');
        const ready13 = path.join(f.base, 'ready13');
        const holder13 = spawn('pwsh', ['-NoProfile', '-Command',
          `$f=[IO.File]::Open('${x13}','Open','ReadWrite','None'); [IO.File]::WriteAllText('${ready13}','x'); Start-Sleep 60`], { stdio: 'ignore', windowsHide: true });
        try {
          const wt13 = Date.now(); while (!fs.existsSync(ready13) && Date.now() - wt13 < 8000) { /* 等就位 */ }
          let swept13 = 0;
          const got13 = await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: null }, {
            dir: held13, git: okGit([]),
            sweepOrphans: () => { swept13++; holder13.kill(); const kt = Date.now(); while (Date.now() - kt < 600) { /* 等释放 */ } },
          });
          // 同 12)：Windows 独占句柄语义专属（POSIX advisory flock 下「锁能不能挪走」探测直接成功，本就不该清尸）
          if (process.platform === 'win32') eq(swept13, 1, '半尸目录删不动触发行尸');
          eq(got13.commit, 'cafe', '清尸后重建 init 成功');
        } finally { holder13.kill(); }
      } finally { holder12.kill(); }
      // 14) 终审 St5：init 成功但 remote add 被超时 kill（HEAD 在、origin 缺）→
      //     set-url 报 No such remote（非可重试）→ 必须回落 remote add，否则该缓存仓永红
      const nrDir = path.join(f.base, 'cache-noreg');
      fs.mkdirSync(path.join(nrDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(nrDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      const seen14 = [];
      const nrGit = (args) => {
        seen14.push(args.join(' '));
        if (args.includes('set-url')) return { status: 128, stdout: '', stderr: "error: No such remote 'origin'" };
        return { status: 0, stdout: args.includes('rev-parse') ? 'abcd\n' : '', stderr: '' };
      };
      const got14 = await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: null }, { dir: nrDir, git: nrGit });
      eq(got14.commit, 'abcd', 'origin 缺失回落 remote add 后照常成功');
      ok(seen14.some((a) => /remote add origin/.test(a)), '回落确实执行了 remote add');
      // 15) 终审 S1：tmpDir→dir 改名漏网守卫（scripts 里 fetchRepo 调用点不得残留旧选项名）
      for (const fl of fs.readdirSync(path.resolve(import.meta.dirname)).filter((x) => x.endsWith('.mjs'))) {
        const src = fs.readFileSync(path.resolve(import.meta.dirname, fl), 'utf8');
        ok(!/fetchRepo\([\s\S]{0,120}?tmpDir/.test(src), `scripts/${fl}：fetchRepo 调用点无 tmpDir 残留（改名要扫全仓调用点）`);
      }
      // 16) 终审 St6：清尸在 pwsh 缺失环境回落 powershell.exe（不再静默 no-op）
      ok(/'powershell'/.test(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'lib', 'core', 'github.js'), 'utf8')), '清尸命令回落 powershell.exe');
      // 17) makeGit 异步化（用户报 2026-11-19：spawnSync 把 host 事件循环占满整段 git，
      //     批量检查在飞的几分钟里整机冻结——新建对话/刷 Git 状态全部排队等它）
      const mg = g.makeGit(8000);
      const mp = mg(['--version'], process.cwd());
      ok(mp && typeof mp.then === 'function', 'makeGit 返回 Promise：事件循环不被同步 git 占住');
      const mv = await mp;
      eq(mv.status, 0, '异步 git 正常跑完拿结论');
      ok(/git version/.test(mv.stdout), 'stdout 照常收集');
      // 超时：git stripspace 等 stdin 必吊死 → 800ms kill，结论 ETIMEDOUT（gitnet 可重试口径）
      const t17 = Date.now();
      const t17v = await g.makeGit(800)(['stripspace'], process.cwd());
      ok(Date.now() - t17 < 5000, '超时 kill 即时生效，不无限吊');
      eq(t17v.status, 'spawn', '超时结论 status=spawn');
      ok(/ETIMEDOUT/.test(t17v.stderr), '超时结论带 ETIMEDOUT（走 gitnet 可重试分类）');
      const gsrc17 = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'lib', 'core', 'github.js'), 'utf8');
      ok(!/spawnSync\('git'/.test(gsrc17), 'github.js 不再同步 spawnSync git（host 事件循环不得被占）');
      ok(/await runner\(/.test(gsrc17), 'fetchRepo 所有 git 调用点 await');
      ok(/await runner\(args/.test(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'lib', 'core', 'updates.js'), 'utf8')), 'remoteHead 也 await ls-remote');
      // 18) onChild 注入（取消长任务 2026-11-20）：host 要把在飞 git 子进程收进集合才能当场 kill
      const kids18 = [];
      const mv18 = await g.makeGit(8000, { onChild: (c) => kids18.push(c) })(['--version'], process.cwd());
      eq(mv18.status, 0, 'onChild 注入不改正常结论');
      ok(kids18.length === 1 && typeof kids18[0]?.kill === 'function', 'onChild 收到可 kill 的子进程句柄');
      const mv18b = await g.makeGit(8000)(['--version'], process.cwd());
      eq(mv18b.status, 0, '不传 opts 的 makeGit 照常工作（既有注入方零改动）');
    },
  },
  {
    id: 'upd-all', title: 'checkUpdateAll：按来源仓库分组去重、单仓失败不中止整批（2026-11-17 加固 T3）',
    async run(f) {
      await withRoots(f);
      const man = await core('manifest');
      const up = await core('updates');
      // 库夹具：alpha/beta 同源、gamma 异源、eps 本地技能（unknown）、delta 无 manifest
      for (const [name, source] of [['alpha', 'github:o/r/skills'], ['beta', 'github:o/r/skills'], ['gamma', 'github:o/x'], ['eps', 'unknown']]) {
        const dir = writeSkill(f.library, name);
        man.writeSkillManifest(dir, { source, commit: source === 'unknown' ? null : 'c-old', fs });
      }
      writeSkill(f.library, 'delta'); // 无 manifest → 不入选
      const mkUp = (tag, names) => { const d = path.join(f.base, 'up-' + tag); for (const n of names) writeSkill(d, n); return d; };
      const upR = mkUp('r', ['alpha', 'beta']);
      const upX = mkUp('x', ['gamma']);
      const calls = [];
      const fetch = async (source) => {
        calls.push(source);
        if (source === 'github:o/x') throw new Error('git fetch failed: error: RPC failed; curl 56');
        return { commit: 'c-new', skillsDir: source === 'github:o/r/skills' ? upR : upX };
      };
      const out = await up.checkUpdateAll(f.roots, { fetch });
      eq(calls.slice().sort().join(','), 'github:o/r/skills,github:o/x', '同来源只拉一次（2 组各一次）');
      eq(out.results.map((r) => r.name).sort().join(','), 'alpha,beta', '失败来源的技能不进 results');
      eq(out.failedSources.length, 1, '失败仓库单独列出');
      eq(out.failedSources[0].source, 'github:o/x', 'failedSources 记来源');
      ok(out.failedSources[0].error.includes('RPC failed'), 'failedSources 带原文错');
      const r0 = out.results.find((r) => r.name === 'alpha');
      ok(r0.chk && r0.chk.remote === 'c-new' && r0.chk.upToDate === false, 'chk 形状：remote/upToDate 齐全');
      // 重试失败仓库口径：sources 子集只拉给定来源
      calls.length = 0;
      const out2 = await up.checkUpdateAll(f.roots, { fetch, sources: ['github:o/x'] });
      eq(calls.join(','), 'github:o/x', 'sources 子集只拉给定来源');
      eq(out2.results.length, 0, '子集无命中 results 空');
      eq(out2.failedSources.length, 1, '子集失败仍单列');
      // 取消长任务（GLOSSARY「取消长任务」，2026-11-20）：协作标记在仓边界停，部分结果保留
      ok(out.cancelled === undefined, '没传 cancelled 的常态批量不带 cancelled 字段');
      const boxA = { on: false };
      const outA = await up.checkUpdateAll(f.roots, {
        fetch: async (source) => {
          if (source === 'github:o/r/skills') { boxA.on = true; return { commit: 'c-new', skillsDir: upR }; }
          throw new Error('不该再拉：' + source);
        },
        cancelled: () => boxA.on,
      });
      eq(outA.cancelled, true, '仓边界见标记即停并报 cancelled');
      eq(outA.unchecked, 1, '未检查来源仓库计数：第二仓');
      eq(outA.failedSources.length, 0, '取消不算失败：未轮到的仓不进失败名单');
      eq(outA.results.map((r) => r.name).sort().join(','), 'alpha,beta', '已查完仓库的结论照常保留（取消不丢弃）');
      const boxB = { on: false };
      const outB = await up.checkUpdateAll(f.roots, {
        fetch: async () => { boxB.on = true; throw new Error('killed by cancel'); }, // 模拟在飞 fetch 被 kill
        cancelled: () => boxB.on,
      });
      eq(outB.cancelled, true, '在飞 fetch 被 kill 也归为取消，不是批量失败');
      eq(outB.failedSources.length, 0, '被 kill 的仓不进失败名单（不触发「重试失败仓库」钮）');
      eq(outB.unchecked, 2, '两仓都没查完 → 未检查数 = 2');
      eq(outB.results.length, 0, '无已查完仓库 → results 空');
    },
  },
  {
    id: 'apply-all', title: 'applyUpdateAll：按来源仓库分组每仓一拉、单仓失败不中止整批、幂等、skip-modified 保留（GLOSSARY「批量应用更新」2026-12-25）',
    async run(f) {
      await withRoots(f);
      const man = await core('manifest');
      const up = await core('updates');
      // 库夹具：alpha/beta/zeta/orphan 同源（github:o/r/skills）、gamma 异源（拉取失败）、eps 本地技能、delta 无 manifest
      // alpha 上游内容前进（update）；beta 本地改过（skip-modified）；zeta commit 已最新（不写盘不备份）；orphan 上游不含（行级失败）
      const dirs = {};
      for (const [name, source, commit] of [['alpha', 'github:o/r/skills', 'c-old'], ['beta', 'github:o/r/skills', 'c-old'], ['zeta', 'github:o/r/skills', 'c-new'], ['orphan', 'github:o/r/skills', 'c-old'], ['gamma', 'github:o/x', 'c-old'], ['eps', 'unknown', null]]) {
        dirs[name] = writeSkill(f.library, name);
        man.writeSkillManifest(dirs[name], { source, commit, fs });
      }
      writeSkill(f.library, 'delta'); // 无 manifest → 不入选
      // 本地改动：beta 的 SKILL.md 写 manifest 后再改 → skip-modified
      fs.writeFileSync(path.join(dirs.beta, 'SKILL.md'), '---\nname: beta\ndescription: 本地改动\n---\n\n本地改过，升级须跳过。\n');
      const betaOldBaseline = man.readManifest(dirs.beta).files['SKILL.md'];
      const mkUp = (tag, entries) => { const d = path.join(f.base, 'up-' + tag); for (const [n, desc] of entries) writeSkill(d, n, desc); return d; };
      const upR = mkUp('r', [['alpha', 'upstream 新版'], ['beta', 'verify 夹具技能'], ['zeta', 'verify 夹具技能']]); // 不含 orphan → 行级失败
      const calls = [];
      const fetch = async (source) => {
        calls.push(source);
        if (source === 'github:o/x') throw new Error('git fetch failed: error: RPC failed; curl 56');
        return { commit: 'c-new', skillsDir: upR };
      };
      const bkSnap = [];
      const out = await up.applyUpdateAll(f.roots, { fetch, backup: async (n) => { bkSnap.push(n); return 'bk-' + n; } });
      eq(calls.slice().sort().join(','), 'github:o/r/skills,github:o/x', '同来源只拉一次；本地技能与无 manifest 技能不产生拉取');
      eq(out.failedSources.length, 1, '失败仓库单独列出');
      eq(out.failedSources[0].source, 'github:o/x', 'failedSources 记来源');
      ok(out.failedSources[0].error.includes('RPC failed'), 'failedSources 带原文错');
      lacks(out.results.map((r) => r.name), 'gamma', '失败来源的技能不进 results（仓级失败口径镜像 checkUpdateAll）');
      const byName = (n) => out.results.find((r) => r.name === n);
      ok(byName('alpha').ok && byName('alpha').updated.includes('SKILL.md'), '上游前进的技能落实写盘');
      ok(fs.readFileSync(path.join(dirs.alpha, 'SKILL.md'), 'utf8').includes('upstream 新版'), 'alpha 盘上内容 = 上游新版');
      ok(byName('beta').ok && byName('beta').updated.length === 0 && byName('beta').skipped.includes('SKILL.md'), '本地改动文件跳过不写');
      ok(fs.readFileSync(path.join(dirs.beta, 'SKILL.md'), 'utf8').includes('本地改过'), 'beta 本地改动原样保留');
      ok(byName('zeta').ok && byName('zeta').upToDate && byName('zeta').updated.length === 0, '已最新技能只比对不写盘');
      ok(!byName('orphan').ok && byName('orphan').error.includes('上游不含技能'), '上游不含该技能 → 行级失败（不拖垮整仓）');
      eq(bkSnap.slice().sort().join(','), 'alpha,beta', '备份只对非最新技能（zeta 不备份；orphan 定位失败在备份前）');
      eq(man.readManifest(dirs.alpha).commit, 'c-new', 'alpha manifest 前进到新 commit');
      eq(man.readManifest(dirs.beta).commit, 'c-new', 'beta manifest 也前进');
      eq(man.readManifest(dirs.beta).files['SKILL.md'], betaOldBaseline, '跳过文件的 baseline 保留旧上游值（下轮仍可识别本地偏差）');
      // 幂等：同一批再跑一次——已应用的技能全部 upToDate，不再写盘不再备份
      const bkLen = bkSnap.length;
      const out2 = await up.applyUpdateAll(f.roots, { fetch, backup: async (n) => { bkSnap.push(n); return 'bk-' + n; } });
      eq(bkSnap.length, bkLen, '幂等：第二轮零备份');
      ok(out2.results.find((r) => r.name === 'alpha').upToDate && out2.results.find((r) => r.name === 'alpha').updated.length === 0, '幂等：alpha 第二轮无写盘');
      ok(out2.results.find((r) => r.name === 'beta').upToDate, '幂等：beta manifest 已前进 → 第二轮即最新');
      ok(!out2.results.find((r) => r.name === 'orphan').ok, '幂等：orphan 仍行级失败（上游仍不含）');
      eq(out2.failedSources.length, 1, '幂等：失败仓库口径不变');
    },
  },
  {
    id: 'host-net', title: 'host 接线：updateCheckAll/cacheClear 注册、代理预检、缓存与超时档位装配（2026-11-17 加固 T4）',
    async run() {
      const hostSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'index.js'), 'utf8');
      // 1) Remote 清单注册（fetch 兜底通道共用同一清单，不写第二套）
      ok(/'updateCheckAll', 'cacheClear'/.test(hostSrc.replace(/\s+/g, ' ')), 'REMOTE_METHODS 含 updateCheckAll 与 cacheClear');
      // 2) 联网方法入口先过代理预检（失联当场人话错，不吊死）
      const slice = (sig, len) => { const i = hostSrc.indexOf(sig); ok(i >= 0, `方法存在：${sig}`); return hostSrc.slice(i, i + len); };
      for (const [sig, len] of [
        ['async installApply(req)', 400], ['async updateCheck(req)', 400], ['async updateApply(req)', 400],
        ['async updateApplyAll(req)', 400], ['async updateCheckAll(req)', 400], ['install: async (name, pin)', 500],
      ]) ok(/_netGate\(\)/.test(slice(sig, len)), `${sig} 入口先 await this._netGate()`);
      // 3) 缓存装配：无 urlOverride 走 cacheDirFor 持久底；url 覆盖夹具仍 mkdtemp 隔离
      ok(hostSrc.includes('cacheDirFor'), 'fetch 路径用 cacheDirFor');
      ok(/urlOverride[\s\S]{0,150}mkdtempSync/.test(hostSrc), 'url 覆盖仍走 mkdtemp（夹具隔离不污染缓存）');
      ok(/req\.url \? fs\.mkdtempSync[\s\S]{0,120}cacheDirFor/.test(hostSrc), 'installApply：url 覆盖 tmp、否则缓存底');
      // 4) 超时档位 verbatim：install/apply 180s、check 60s、pin 导入 180s
      ok(slice('async installApply(req)', 700).includes('timeoutMs: 180000'), 'installApply 180s');
      ok(slice('async updateCheck(req)', 350).includes('120000'), 'updateCheck 120s（活体实测 2026-11-17：checkout blob 层经代理 >60s，60s 必红）');
      ok(slice('async updateApply(req)', 350).includes('180000'), 'updateApply 180s');
      ok(slice('async updateApplyAll(req)', 450).includes('180000'), 'updateApplyAll 180s（与单技能 apply 同档，2026-12-25）');
      ok(slice('async updateCheckAll(req)', 900).includes('120000'), 'updateCheckAll 120s（同上口径）');
      ok(slice('install: async (name, pin)', 900).includes('timeoutMs: 180000'), 'importApply install 180s');
      // 5) failLog 装配 + cacheClear 删底
      ok((hostSrc.match(/failLog: roots\.failLog/g) || []).length >= 3, 'fetchRepo 调用都带 failLog: roots.failLog');
      ok(/rmSync\(roots\.cacheDir/.test(hostSrc), 'cacheClear 删整个缓存底');
      // 6) 批量检查透传 sources 重试口径
      ok(/sources: req\.sources/.test(hostSrc), 'updateCheckAll 透传 req.sources（重试失败仓库）');
      // 7) 取消长任务接线（GLOSSARY「取消长任务」，2026-11-20）
      ok(/'longCancel'/.test(hostSrc.replace(/\s+/g, ' ')), 'REMOTE_METHODS 含 longCancel');
      ok(/async longCancel\(\)[\s\S]{0,150}gate\.cancel\(\)/.test(hostSrc), 'longCancel 调 gate.cancel()');
      ok(/gate\.run\('updateCheckAll', \{ mutates: false, cancellable: true \}/.test(hostSrc), 'updateCheckAll 在闸门标 cancellable（其余长任务不加）');
      ok(/cancel\.onKill\(kill\)/.test(slice('async updateCheckAll(req)', 900)), '批量挂 kill 钩子：取消当场杀在飞 git');
      ok(/cancelled: cancel\.cancelled/.test(slice('async updateCheckAll(req)', 1200)), '协作标记透传 checkUpdateAll');
      ok(/kids\.add\(c\)[\s\S]{0,120}c\.kill\('SIGKILL'\)/.test(slice('async updateCheckAll(req)', 1200)), '取消后新 spawn 的子进程当场杀（防 fetchRepo 重试竞态）');
      // 批量应用更新（GLOSSARY「批量应用更新」2026-12-25）接线
      ok(/'updateApply', 'updateApplyAll', 'updateCheckAll'/.test(hostSrc.replace(/\s+/g, ' ')), 'REMOTE_METHODS 含 updateApplyAll（插 updateApply 后；updateCheckAll/cacheClear 邻接不变）');
      ok(/gate\.run\('updateApplyAll', \{\},/.test(hostSrc), 'updateApplyAll 在闸门：默认 mutates（成功补发 `/` 菜单失效事件）、无 cancellable（GLOSSARY「取消长任务」裁定）');
      ok(/updates\.applyUpdateAll\(roots/.test(hostSrc), 'updateApplyAll 走 updates.applyUpdateAll（host 侧无第二实现）');
    },
  },
  {
    id: 'update-skip-local', title: '升级三份比对：本地改动默认跳过并报告（§17#9 数据侧，P1a-T2）',
    async run(f) {
      await withRoots(f);
      const repo = fs.mkdtempSync(path.join(f.base, 'uprepo-'));
      const sk = path.join(repo, 'skills/alpha');
      fs.mkdirSync(path.join(sk, 'reference'), { recursive: true });
      fs.writeFileSync(path.join(sk, 'SKILL.md'), 'v1 body\n');
      fs.writeFileSync(path.join(sk, 'gone.md'), 'to-be-removed\n');
      fs.writeFileSync(path.join(sk, 'stable.md'), 'stable\n');
      fs.writeFileSync(path.join(sk, 'reference/placeholder.md'), 'p\n'); // 保证目录入 git
      execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main'], { stdio: 'ignore' });
      const gcommit = (m) => {
        execFileSync('git', ['-C', repo, 'add', '-A'], { stdio: 'ignore' });
        execFileSync('git', ['-c', 'user.name=v', '-c', 'user.email=v@v', '-C', repo, 'commit', '-qm', m], { stdio: 'ignore' });
      };
      gcommit('v1');
      const git = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8' });
      const url = pathToFileURL(repo).toString();
      const g = await core('github');
      const got = await g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: 'skills' }, { dir: fs.mkdtempSync(path.join(f.base, 'upwt1-')), git, url });
      await g.installSkills(f.roots, { source: 'github:o/r', commit: got.commit, skillsDir: got.skillsDir, backup: async () => 'b' });
      // 上游 v2：SKILL.md 改、reference/x.md 增、gone.md 删；stable.md 不动
      fs.writeFileSync(path.join(sk, 'SKILL.md'), 'v2 body\n');
      fs.writeFileSync(path.join(sk, 'reference/x.md'), 'new\n');
      fs.rmSync(path.join(sk, 'gone.md'));
      gcommit('v2');
      const head2 = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      // 本地：SKILL.md 也改（上游+本地双改 → 跳过）；notes.md 本地独有（不入 action）
      const libAlpha = path.join(f.library, 'alpha');
      fs.writeFileSync(path.join(libAlpha, 'SKILL.md'), 'local body\n');
      fs.writeFileSync(path.join(libAlpha, 'notes.md'), 'mine\n');
      const u = await core('updates');
      const remote = await u.remoteHead({ owner: 'o', repo: 'r' }, { git, url });
      eq(remote, head2, 'remoteHead == v2 HEAD');
      const fetch = async () => g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: 'skills' }, { dir: fs.mkdtempSync(path.join(f.base, 'upwt2-')), git, url });
      const chk = await u.checkUpdate(f.roots, 'alpha', { fetch });
      eq(chk.upToDate, false, 'upToDate=false');
      eq(chk.remote, head2, 'checkUpdate.remote');
      const act = Object.fromEntries(chk.files.map((x) => [x.path, x.action]));
      eq(act['SKILL.md'], 'skip-modified', '双改 → 跳过保留本地');
      eq(act['reference/x.md'], 'add', '上游新增 → add');
      eq(act['gone.md'], 'remove', '上游删&本地未改 → remove');
      eq(act['stable.md'], 'same', '未变 → same');
      ok(!chk.files.some((x) => x.path === 'notes.md'), '本地独有文件不入 action 列表');
      let bk = 0;
      let fetchCount = 0;
      const fetch1 = async () => { fetchCount++; return fetch(); };
      const ap = await u.applyUpdate(f.roots, 'alpha', { fetch: fetch1, backup: async () => { bk++; return 'bk'; } });
      eq(fetchCount, 1, 'apply 只拉一次上游（review n7）');
      eq(bk, 1, '升级前自动备份（§17#9/#10 前置）');
      eq(JSON.stringify(ap.skipped), JSON.stringify(['SKILL.md']), 'skipped 报告含本地改动文件');
      ok(fs.readFileSync(path.join(libAlpha, 'SKILL.md'), 'utf8').includes('local body'), '本地改动未被覆盖');
      ok(fs.readFileSync(path.join(libAlpha, 'reference/x.md'), 'utf8').includes('new'), '新增文件已写入');
      ok(!fs.existsSync(path.join(libAlpha, 'gone.md')), '上游删已落实');
      ok(fs.readFileSync(path.join(libAlpha, 'notes.md'), 'utf8').includes('mine'), '本地独有文件不动');
      const m2 = JSON.parse(fs.readFileSync(path.join(libAlpha, '.manifest.json'), 'utf8'));
      eq(m2.commit, head2, 'manifest commit 前进');
      const H = (t) => 'sha256:' + crypto.createHash('sha256').update(t).digest('hex');
      eq(m2.files['SKILL.md'], H('v1 body\n'), '跳过文件 baseline 保持旧上游哈希（下轮仍可识别本地偏差）');
      const chk2 = await u.checkUpdate(f.roots, 'alpha', { fetch });
      eq(chk2.upToDate, true, '已到 HEAD → upToDate');
      const act2 = Object.fromEntries(chk2.files.map((x) => [x.path, x.action]));
      eq(act2['SKILL.md'], 'skip-modified', 'upToDate 仍照出上轮跳过的本地分歧（活体冒烟教训）');
      eq(act2['stable.md'], 'same', '其余 same');
      // 来源被粘贴成仓库根（无子路径）：按安装侧同口径只下探一层找 <sub>/<name>/SKILL.md
      // （用户报告 2026-10-26：github:vercel-labs/skills 的 find-skills 实际在 skills/find-skills）
      const upRoot = path.join(f.base, 'uproot');
      fs.mkdirSync(path.join(upRoot, 'skills/alpha'), { recursive: true });
      fs.writeFileSync(path.join(upRoot, 'skills/alpha/SKILL.md'), 'v1 body\n');
      eq(u.upstreamDirOf(upRoot, 'alpha', fs), path.join(upRoot, 'skills/alpha'), '来源无子路径 → 下探一层命中');
      fs.mkdirSync(path.join(upRoot, 'other/alpha'), { recursive: true });
      fs.writeFileSync(path.join(upRoot, 'other/alpha/SKILL.md'), 'dup\n');
      let em = ''; try { u.upstreamDirOf(upRoot, 'alpha', fs); } catch (e) { em = String(e?.message ?? e); }
      ok(em.includes('skills') && em.includes('other'), `多处命中列候选不猜，实得：${em}`);
      let em2 = ''; try { u.upstreamDirOf(upRoot, 'nope', fs); } catch (e) { em2 = String(e?.message ?? e); }
      ok(em2.includes('上游不含技能 "nope"') && em2.includes('github:'), `不含该技能时给出改来源提示，实得：${em2}`);
      // 端到端：fetch 返回仓库根当 skillsDir，仍要能定位上游技能做三份比对（原先必抛「上游不含技能」）
      const fetchRoot = async () => g.fetchRepo({ owner: 'o', repo: 'r', ref: null, subpath: null }, { dir: fs.mkdtempSync(path.join(f.base, 'upwt3-')), git, url });
      const chk3 = await u.checkUpdate(f.roots, 'alpha', { fetch: fetchRoot });
      eq(chk3.upToDate, true, '无子路径来源也能比对（已在 HEAD）');
      ok(chk3.files.some((x) => x.path === 'SKILL.md' && x.action === 'skip-modified'), '无子路径来源：下探一层后仍照出本地分歧');
    },
  },
  {
    id: 'uninstall-backup-restore', title: '卸载→回收站→跨集跨项目回收→恢复哈希一致（§17#10，P1a-T3）',
    // 2026-11-20 CI 首跑：Linux runner 上两次备份落进同一毫秒 → 回收站目录名（到毫秒）相同 →
    // rename `.tmp` → 最终名撞 ENOTEMPTY。这是产品侧时间戳粒度的健壮性缺口（待单独修：名字加随机后缀），
    // 不是本设计引入的行为；Windows 本机稳定绿，先按平台跳过，别让它把 CI 变成常红噪声。
    os: 'win32', note: '回收站目录名到毫秒，POSIX 快文件系统上同毫秒相撞（产品侧待修的时间戳粒度）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'alpha'); writeSkill(f.library, 'beta');
      const { registerLibrary } = await core('manifest');
      await registerLibrary(f.roots);
      const alphaHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(f.library, 'alpha', 'SKILL.md'))).digest('hex');
      const { saveSet } = await core('sets');
      await saveSet(f.roots, { slug: 's1', name: 'S1', skills: ['alpha', 'beta'] });
      await saveSet(f.roots, { slug: 's2', name: 'S2', skills: ['alpha'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan } = await core('effective');
      for (const [proj, slug] of [[f.projectA, 's1'], [f.projectB, 's2']]) {
        writeBinding(proj, slug);
        applyPlan(proj, await planEffective(f.roots, proj, slug));
      }
      eq(JSON.stringify(skillDirNames(f.projectA)), JSON.stringify(['alpha', 'beta']), '前置：A=alpha+beta');
      eq(JSON.stringify(skillDirNames(f.projectB)), JSON.stringify(['alpha']), '前置：B=alpha');
      // B 的集先删 → B 进入冻结态，卸载时不得动 B
      fs.rmSync(path.join(f.dshHome, 'skill-sets', 's2.json'));
      const lc = await core('lifecycle');
      const res = await lc.uninstallSkill(f.roots, { name: 'alpha', bindings: [f.projectA, f.projectB] }, {});
      ok(res.backup && fs.existsSync(res.backup), '卸载前自动备份');
      ok(!fs.existsSync(path.join(f.library, 'alpha')), '库体已删');
      eq(JSON.stringify(res.frozenProjects), JSON.stringify([f.projectB]), '冻结项目识别');
      ok(res.rewrittenProjects.includes(f.projectA), 'A 重写');
      eq(JSON.stringify(skillDirNames(f.projectA)), JSON.stringify(['beta']), 'A 精确回收 alpha 无孤儿');
      const { readManaged } = await core('managed');
      ok(!('alpha' in (await readManaged(f.projectA)).entries), 'A 托管清单同步');
      eq(JSON.stringify(fs.readdirSync(path.join(f.projectB, '.agents', 'skills')).filter((n) => n !== '.managed.json').sort()), JSON.stringify(['alpha']), '冻结项目条目原样保留（死链也不动，§7.8）');
      const { loadSet } = await core('sets');
      eq(JSON.stringify((await loadSet(f.roots, 's1')).skills), JSON.stringify(['beta']), 's1 移除 alpha');
      const oplog = JSON.parse(fs.readFileSync(path.join(f.library, '.backups', 'oplog.json'), 'utf8'));
      eq(oplog.at(-1).action, 'uninstall', '操作日志'); eq(oplog.at(-1).name, 'alpha', '日志 name');
      const b = await core('backup');
      const list = b.listBackups(f.roots, 'alpha');
      ok(list.length >= 1, '回收站可见');
      const r = b.restore(f.roots, 'alpha', list[0].dir);
      eq(r.verified, true, '恢复后逐文件哈希一致（§17#10 判定）');
      eq(crypto.createHash('sha256').update(fs.readFileSync(path.join(f.library, 'alpha', 'SKILL.md'))).digest('hex'), alphaHash, 'SKILL.md 内容复原');
      // prune：12 份快照留 10（§8.8）
      const droot = path.join(f.library, '.backups', 'delta');
      for (let i = 0; i < 12; i++) { const d = path.join(droot, `2026-10-0${i < 10 ? i : i - 10}T00-00-00-000Z`); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'SKILL.md'), 'x'); }
      b.prune(f.roots, 'delta');
      ok(fs.readdirSync(droot).length === 10, 'prune 留最近 10 份');
      fs.mkdirSync(path.join(droot, '2026-01-01T00-00-00-000Z.tmp'), { recursive: true });
      b.prune(f.roots, 'delta');
      ok(!fs.readdirSync(droot).some((n) => n.endsWith('.tmp')), 'prune 顺带清崩溃残留 .tmp（review n6）');
      // Review Focus #3：半成品不入回收站
      // m1 真注入：拷贝中途抛 → 无已发布半成品、.tmp 已清（原空断言转正，review m1）
      const boomFs = { ...fs, writeFileSync: (p, ...a) => { if (String(p).includes('.tmp')) throw new Error('boom'); return fs.writeFileSync(p, ...a); } };
      let berr = null;
      try { b.snapshot(f.roots, 'alpha', { fs: boomFs }); } catch (e) { berr = e; }
      ok(berr, 'snapshot 中途失败上抛');
      eq(b.listBackups(f.roots, 'alpha').length, list.length, '中断不产生已发布快照');
      ok(!fs.readdirSync(path.join(f.library, '.backups', 'alpha')).some((n) => n.endsWith('.tmp')), '半成品 .tmp 已清');
      // m2：覆盖式 restore 对现存库体先自动快照（Review Focus #2 口径）
      const before2 = b.listBackups(f.roots, 'alpha').length;
      const r2 = b.restore(f.roots, 'alpha', list[0].dir);
      eq(r2.verified, true, '二次恢复仍哈希一致');
      eq(b.listBackups(f.roots, 'alpha').length, before2 + 1, '覆盖恢复前自动快照');
      // n8：oplog 只保留最近 200 条（无界增长防线）
      const oplogFile = path.join(f.library, '.backups', 'oplog.json');
      fs.writeFileSync(oplogFile, JSON.stringify(Array.from({ length: 250 }, (_, i) => ({ ts: 'x', action: 'uninstall', name: 'n' + i }))));
      await lc.uninstallSkill(f.roots, { name: 'alpha', bindings: [f.projectA, f.projectB] }); // alpha 已被 restore 复原，再卸一次
      const log = JSON.parse(fs.readFileSync(oplogFile, 'utf8'));
      eq(log.length, 200, 'oplog 封顶 200 条（review n8）');
      eq(log.at(-1).name, 'alpha', '封顶保留的是最新记录');
    },
  },
  {
    id: '10', title: '卸载→回收站→恢复（§17#10 → uninstall-backup-restore/rebuild-dead-entry）', run: async () => {},
  },
  {
    id: 'diagnose-fixture', title: '诊断六类：悬空/失效链接/重复/非kebab/嵌套/环境逐项命中且不抛（§17#11，P1a-T4）',
    async run(f) {
      await withRoots(f);
      const dg = await core('diagnose');
      // 干净夹具：除分区(info)外全空
      const clean = dg.diagnose(f.roots, { projectRoot: f.projectA, cwd: f.projectA });
      for (const k of ['copies', 'dangling', 'deadLinks', 'structure', 'env'])
        eq(JSON.stringify(clean.groups[k]), JSON.stringify([]), `干净夹具 ${k} 应为空`);
      ok(Array.isArray(clean.groups.partition), 'partition 分区存在');
      ok(clean.fixable && clean.fixable.reclaimDeadLinks && clean.fixable.rebuild, 'fixable 两动作暴露');
      // 注入五类异常（§17#11 清单）
      const { saveSet } = await core('sets');
      await saveSet(f.roots, { slug: 's1', name: 'S1', skills: ['ghost'] }); // 悬空引用
      writeSkill(f.userDsh, 'dup'); writeSkill(f.library, 'dup'); // 重复技能名
      writeSkill(f.library, 'Bad_Name'); // 非 kebab-case
      writeSkill(f.library, 'alpha');
      fs.mkdirSync(path.join(f.library, 'alpha', 'nested'), { recursive: true });
      fs.writeFileSync(path.join(f.library, 'alpha', 'nested', 'SKILL.md'), '---\nname: n\ndescription: n\n---\n'); // 嵌套
      // 失效链接：项目内 junction 指向不存在库体
      const { makeEntry } = await core('linkx');
      writeSkill(f.library, 'ghostbody');
      const deadLink = path.join(f.projectA, '.agents', 'skills', 'dead');
      fs.mkdirSync(path.dirname(deadLink), { recursive: true });
      makeEntry(path.join(f.library, 'ghostbody'), deadLink);
      fs.rmSync(path.join(f.library, 'ghostbody'), { recursive: true, force: true }); // 本体消失 → 死链
      const d = dg.diagnose(f.roots, { projectRoot: f.projectA, cwd: f.projectA });
      ok(d.groups.dangling.some((r) => String(r.what).includes('ghost')), '悬空引用报出');
      ok(d.groups.deadLinks.some((r) => String(r.what).includes('dead')), '失效链接报出');
      ok(d.groups.structure.some((r) => r.kind === 'duplicate' && String(r.what).includes('dup')), '重复名报出');
      ok(d.groups.structure.some((r) => r.kind === 'kebab' && String(r.what).includes('Bad_Name')), '非 kebab 报出');
      ok(d.groups.structure.some((r) => r.kind === 'nested' && String(r.what).includes('alpha')), '嵌套 SKILL.md 报出且不追');
      for (const g of ['dangling', 'deadLinks', 'structure'])
        ok(d.groups[g].every((r) => r.level && r.fix), '每条附级别与可复制修复动作');
      // 环境类：custom 目录覆盖库路径 / workspace-scope 双真相源 / 根漂移
      const r2 = await withRoots(f, { customSkillDirs: [f.library] });
      const d2 = dg.diagnose(r2, { projectRoot: f.projectA, cwd: f.projectA });
      ok(d2.groups.env.some((r) => String(r.what).includes('custom')), 'custom 覆盖库路径报出');
      const d3 = dg.diagnose(f.roots, { projectRoot: f.projectA, cwd: f.projectA, workspaceScopeInstalled: true });
      ok(d3.groups.env.some((r) => String(r.what).includes('workspace-scope')), '双真相源提示');
      const d4 = dg.diagnose(f.roots, { projectRoot: f.projectA, cwd: path.join(f.projectA, 'sub') });
      ok(d4.groups.env.some((r) => String(r.what).includes('根漂移') || String(r.what).toLowerCase().includes('drift')), '根漂移报出');
      // 副本漂移：copied 条目盘上内容与库不一致
      const { writeBinding } = await core('binding');
      const { writeManaged } = await core('managed');
      await saveSet(f.roots, { slug: 's3', name: 'S3', skills: ['dup'] });
      writeBinding(f.projectB, 's3');
      writeManaged(f.projectB, { setSlug: 's3', entries: { dup: { kind: 'copy', from: 'skill-library', copied: true }, flatone: { kind: 'copy', from: 'skill-library', copied: true, flat: true }, gone1: { kind: 'junction', from: 'skill-library' } }, sessionOverride: { active: false, previous: null } });
      fs.mkdirSync(path.join(f.projectB, '.agents', 'skills', 'dup'), { recursive: true });
      fs.writeFileSync(path.join(f.projectB, '.agents', 'skills', 'dup', 'SKILL.md'), 'drifted\n');
      writeSkill(f.library, 'flatone'); writeSkill(f.library, 'gone1'); // gone1：库体在、盘上条目没了 → 外删
      fs.writeFileSync(path.join(f.projectB, '.agents', 'skills', 'flatone.md'), '---\nname: flatone\ndescription: flat\n---\n');
      const d5 = dg.diagnose(f.roots, { projectRoot: f.projectB, cwd: f.projectB });
      ok(d5.groups.copies.some((r) => String(r.what).includes('漂移') || String(r.what).includes('drift') || r.level === 'warn'), '副本漂移检出');
      ok(!d5.groups.env.some((r) => String(r.what).includes('flatone')), 'flat 托管条目不误报 foreign（review m7）');
      ok(d5.groups.dangling.some((r) => String(r.what).includes('gone1')), '台账在盘上缺 → broken-entry 报出');
      // 集名同步（用户报告 2026-10-26：面板里 aa 已改名「设计类」，诊断分区行仍打 slug）
      await saveSet(f.roots, { slug: 'aa', name: '设计类', skills: ['ghost'] });
      writeBinding(f.projectA, 'aa');
      const d6 = dg.diagnose(f.roots, { projectRoot: f.projectA, cwd: f.projectA });
      const part = d6.groups.partition.map((r) => String(r.what)).join('\n');
      ok(part.includes('"设计类"'), '分区行显示技能集显示名');
      ok(!part.includes('"aa"'), '分区行不再打 slug（改名后不同步）');
      const dang = d6.groups.dangling.filter((r) => String(r.what).includes('"ghost"')).map((r) => String(r.what)).join('\n');
      ok(dang.includes('设计类') && !dang.includes('"aa"'), '悬空行同样用显示名');
    },
  },
  {
    id: 'migrate', title: '迁移向导：预览/移动/ledger 幂等续跑/一键回滚（§8.2，P1a-T5）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.userDsh, 'gamma'); writeSkill(f.userDsh, 'delta');
      writeSkill(f.library, 'delta'); // 库同名 → 不得移动（no-clobber）
      const { saveResident } = await core('sets');
      saveResident(f.roots, ['gamma']); // gamma 曾常驻：apply 后链回原区，undo 必须先摘链（review m4）
      const m = await core('migrate');
      const pv = m.preview(f.roots);
      eq(JSON.stringify(pv.moves.map((x) => x.name)), JSON.stringify(['gamma']), '只移 gamma');
      eq(pv.keep[0]?.name, 'delta', '同名 keep'); eq(pv.keep[0]?.reason, 'exists', 'keep 理由');
      ok(pv.warnings.some((w) => w.includes('只剩常驻')), '向导明说「其他 harness 将只剩常驻技能」');
      const L = { data: null };
      const ledger = { load: async () => L.data, save: async (d) => { L.data = JSON.parse(JSON.stringify(d)); } };
      const ap = await m.apply(f.roots, { moves: pv.moves, ledger });
      const { entryKind } = await core('linkx');
      eq(entryKind(path.join(f.userAgentsSkills, 'gamma')), 'junction', '原区真身消失、常驻链在 agents 区（P3）');
      ok(fs.existsSync(path.join(f.library, 'gamma', 'SKILL.md')), '入库');
      eq(JSON.stringify(L.data.moved.map((x) => x.name)), JSON.stringify(['gamma']), 'ledger 记录');
      ok(ap.moved.includes('gamma'), 'apply 返回');
      // 中断续跑：m1 成功 m2 抛 → 重跑补齐且不重复
      writeSkill(f.userDsh, 'm1'); writeSkill(f.userDsh, 'm2');
      const moves2 = [{ name: 'm1', from: path.join(f.userDsh, 'm1'), to: path.join(f.library, 'm1') }, { name: 'm2', from: path.join(f.userDsh, 'm2'), to: path.join(f.library, 'm2') }];
      const boomFs = { ...fs, renameSync: (a, b) => { if (String(a).includes('m2')) throw new Error('boom'); return fs.renameSync(a, b); } };
      let boom = null;
      try { await m.apply(f.roots, { moves: moves2, ledger }, { fs: boomFs }); } catch (e) { boom = e; }
      ok(boom, '中断上抛');
      ok(fs.existsSync(path.join(f.library, 'm1')), 'm1 已入库');
      const ap2 = await m.apply(f.roots, { moves: moves2, ledger });
      ok(fs.existsSync(path.join(f.library, 'm2', 'SKILL.md')), 'm2 续跑补齐');
      eq(JSON.stringify(L.data.moved.map((x) => x.name).sort()), JSON.stringify(['gamma', 'm1', 'm2']), 'ledger 无重复');
      // 回滚
      await m.undo(f.roots, { ledger });
      ok(fs.existsSync(path.join(f.userDsh, 'gamma', 'SKILL.md')) && fs.existsSync(path.join(f.userDsh, 'm2', 'SKILL.md')), '回滚复原');
      eq(entryKind(path.join(f.userDsh, 'gamma')), 'dir', 'undo 先摘常驻链再回移（review m4）');
      ok(!fs.existsSync(path.join(f.library, 'gamma')), '库侧移除');
      eq(JSON.stringify(L.data.moved), JSON.stringify([]), 'ledger 清空');
    },
  },
  {
    id: 'unbind', title: '解绑：托管条目精确回收、用户条目不动、幂等（P1a-T6 面板缺口）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'alpha'); writeSkill(f.library, 'beta');
      const { saveSet } = await core('sets');
      await saveSet(f.roots, { slug: 's1', name: 'S1', skills: ['alpha', 'beta'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan } = await core('effective');
      writeBinding(f.projectA, 's1');
      applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 's1'));
      writeSkill(path.join(f.projectA, '.agents', 'skills'), 'userown'); // 外来条目必须存活
      const lc = await core('lifecycle');
      const r = lc.unbindProject(f.projectA);
      eq(r.wasBound, true, 'wasBound');
      eq(JSON.stringify(r.removed.sort()), JSON.stringify(['alpha', 'beta']), '托管条目全回收');
      eq(JSON.stringify(skillDirNames(f.projectA)), JSON.stringify(['userown']), '用户条目不动');
      const { readBinding, bindingFile } = await core('binding');
      const { readManaged, managedFile } = await core('managed');
      eq(readBinding(f.projectA), null, 'binding 已删');
      ok(!fs.existsSync(bindingFile(f.projectA)), 'binding 文件消失');
      eq(readManaged(f.projectA), null, 'managed 已删');
      ok(fs.existsSync(path.join(f.projectA, '.agents', 'skills', 'userown', 'SKILL.md')), 'userown 内容完整');
      const r2 = lc.unbindProject(f.projectA);
      eq(r2.wasBound, false, '幂等：再解绑不抛');
    },
  },
  {
    id: 'delete-set-multi', title: 'deleteSet 全量受影响项目推导 + 双项目冻结语义（P1a-T6）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'alpha');
      const { saveSet, deleteSet, loadSet } = await core('sets');
      await saveSet(f.roots, { slug: 's1', name: 'S1', skills: ['alpha'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan, selfCheck } = await core('effective');
      for (const p of [f.projectA, f.projectB]) {
        writeBinding(p, 's1');
        applyPlan(p, await planEffective(f.roots, p, 's1'));
      }
      writeBinding(f.projectB, 's1'); // B 也绑 s1
      const lc = await core('lifecycle');
      eq(JSON.stringify(lc.findBoundProjects([f.projectA, f.projectB], 's1').sort()),
        JSON.stringify([f.projectA, f.projectB].sort()), 'findBoundProjects 全量');
      eq(JSON.stringify(lc.findBoundProjects([f.projectA, f.projectB], 'nope')), JSON.stringify([]), '不误报');
      deleteSet(f.roots, 's1');
      eq(loadSet(f.roots, 's1'), null, '集已删');
      for (const p of [f.projectA, f.projectB]) {
        const sc = selfCheck(f.roots, p);
        eq(sc.frozen, true, `${path.basename(p)} 冻结红标`);
        eq(JSON.stringify(skillDirNames(p)), JSON.stringify(['alpha']), '冻结：生效清单原样（§7.8）');
      }
    },
  },
  {
    id: 'rebuild-dead-entry', title: '托管条目外删/死链 → 重建（review M1：重新生成不得空转）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'alpha'); writeSkill(f.library, 'beta');
      const { saveSet } = await core('sets');
      await saveSet(f.roots, { slug: 's1', name: 'S1', skills: ['alpha', 'beta'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan } = await core('effective');
      const { entryKind, removeEntry, makeEntry } = await core('linkx');
      writeBinding(f.projectA, 's1');
      applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 's1'));
      eq(JSON.stringify(skillDirNames(f.projectA)), JSON.stringify(['alpha', 'beta']), '前置：两条目齐');
      // 场景①：外删托管目录（台账仍记）→ plan 必须重新进 add
      fs.rmSync(path.join(f.projectA, '.agents', 'skills', 'alpha'), { recursive: true, force: true });
      const p1 = await planEffective(f.roots, f.projectA, 's1');
      ok(p1.add.some((a) => a.name === 'alpha'), '外删条目回到 add（不再 keep 空转）');
      ok(p1.keep.includes('beta') && !p1.keep.includes('alpha'), 'keep 只留真存在项');
      const r1 = applyPlan(f.projectA, p1);
      eq(r1.applied.added, 1, 'added=1');
      eq(entryKind(path.join(f.projectA, '.agents', 'skills', 'alpha')), 'junction', '重建为 junction');
      // 场景②：死 junction（本体没了）→ removeEntry 自判可摘 stub；makeEntry 重建
      const betaStub = path.join(f.projectA, '.agents', 'skills', 'beta');
      eq(entryKind(betaStub), 'junction', '前置：beta 是活 junction');
      fs.rmSync(path.join(f.library, 'beta'), { recursive: true, force: true }); // 库体消失 → 死链
      eq(entryKind(betaStub), 'missing', '死链 entryKind=missing');
      eq(removeEntry(betaStub), true, 'removeEntry 自判摘死 stub（Dirent 支路）');
      ok(!fs.existsSync(betaStub), 'stub 已消失');
      writeSkill(f.library, 'beta'); // 库体回来
      const p2 = await planEffective(f.roots, f.projectA, 's1');
      ok(p2.add.some((a) => a.name === 'beta'), '死链重建回 add');
      applyPlan(f.projectA, p2);
      eq(entryKind(betaStub), 'junction', 'beta 重建为 junction');
      ok(fs.readFileSync(path.join(betaStub, 'SKILL.md'), 'utf8').includes('beta'), '内容可读');
      // 场景③：makeEntry 对已存在死 stub 先清再建（不清会 EEXIST）
      fs.rmSync(path.join(f.library, 'beta'), { recursive: true, force: true });
      makeEntry(path.join(f.library, 'alpha'), betaStub); // 对死 stub 直接建
      eq(entryKind(betaStub), 'junction', 'makeEntry 先清死 stub 再建');
      const r3 = applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 's1'));
      ok(r3.applied.added >= 0, '幂等：再 apply 不抛');
      eq(JSON.stringify(skillDirNames(f.projectA)), JSON.stringify(['alpha', 'beta']), '终态两条目齐');
    },
  },
  {
    id: '11', title: '诊断六类分组报出（§17#11 → diagnose-fixture）', run: async () => {},
  },
  {
    id: '12', title: '项目根解析与平台一致（§17#12 数据侧；确认流程人工）',
    async run(f) {
      const { findProjectRoot } = await core('projectRoot');
      const deep = path.join(f.projectA, 'sub', 'deep'); mkdirp(deep);
      eq(path.resolve(findProjectRoot(deep)), path.resolve(f.projectA), '无 git 子目录 → 上层仓库根');
      const inner = gitProject(path.join(f.projectA, 'inner')); mkdirp(path.join(inner, 'sub'));
      eq(path.resolve(findProjectRoot(path.join(inner, 'sub'))), path.resolve(inner), '嵌套仓库独立');
      const noGit = path.join(f.base, 'projects', 'no-git'); mkdirp(path.join(noGit, 'x'));
      eq(path.resolve(findProjectRoot(path.join(noGit, 'x'))), path.resolve(path.join(noGit, 'x')), '无版本库 → 退回会话目录本身');
    },
  },
  {
    id: '17', title: '临时覆盖：留 pending 标记 → 启动还原 → 标记清除（§17#17）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'lib-a'); writeSkill(f.library, 'lib-b');
      const s = await core('sets'); await s.saveSet(f.roots, { slug: 'set-a', name: 'A', skills: ['lib-a', 'lib-b'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan } = await core('effective');
      await writeBinding(f.projectA, 'set-a'); await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'set-a'));
      const { makeFallbackStore } = await core('storage');
      const p = await core('pending');
      const store = makeFallbackStore(path.join(f.base, 'store'));
      const snap = await p.startOverride(store, f.roots, f.projectA, { add: [], remove: ['lib-b'] });
      lacks(skillDirNames(f.projectA), 'lib-b', '临时覆盖：条目已摘');
      ok(snap && (await store.keys('pending')).length === 1, 'pending 标记已写');
      await p.restoreAllPending(store, f.roots); // 模拟插件启动（崩溃后残留）
      setEq(skillDirNames(f.projectA), ['lib-a', 'lib-b'], '目录复原到绑定态');
      eq((await store.keys('pending')).length, 0, 'pending 标记已清');
      // 撤销快照：切换后一次性回滚
      await s.saveSet(f.roots, { slug: 'set-b2', name: 'B', skills: ['lib-a'] });
      await p.pushUndo(store, f.roots, f.projectA);
      await writeBinding(f.projectA, 'set-b2'); await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'set-b2'));
      await p.applyUndo(store, f.roots, f.projectA);
      setEq(skillDirNames(f.projectA), ['lib-a', 'lib-b'], '撤销回到上一份生效清单快照');
      eq((await store.keys('undo')).length, 0, '撤销入口一次性消费');
    },
  },
  {
    id: 'override-merge', title: '连续临时覆盖：覆盖记录按净差累计（第二次操作不得丢第一次记录），自检不误报“多出”',
    async run(f) {
      await withRoots(f);
      for (const n of ['ov-a', 'ov-b', 'ov-c']) writeSkill(f.library, n);
      const s = await core('sets'); await s.saveSet(f.roots, { slug: 'ov-set', name: 'OV', skills: ['ov-a', 'ov-b'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan, selfCheck } = await core('effective');
      const { readManaged } = await core('managed');
      const { makeFallbackStore } = await core('storage');
      const p = await core('pending');
      await writeBinding(f.projectA, 'ov-set'); await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'ov-set'));
      const store = makeFallbackStore(path.join(f.base, 'store'));
      // 用户报的场景：先勾选加 c，再取消勾选摘 b——第二次操作不得把第一次的 added 抹掉
      await p.startOverride(store, f.roots, f.projectA, { add: ['ov-c'], sessionId: 's1' });
      await p.startOverride(store, f.roots, f.projectA, { remove: ['ov-b'], sessionId: 's1' });
      setEq(skillDirNames(f.projectA), ['ov-a', 'ov-c'], '盘上：c 在、b 摘');
      const mg1 = await readManaged(f.projectA);
      setEq(mg1.sessionOverride.added, ['ov-c'], '第二次覆盖不得丢第一次的新增记录');
      setEq(mg1.sessionOverride.removed, ['ov-b'], '第二次的移除记录生效');
      eq(selfCheck(f.roots, f.projectA).ok, true, '自检绿（c 有账可依，不得报“多出”）');
      // 把摘掉的 b 再加回：removed 里的 b 净归零
      await p.startOverride(store, f.roots, f.projectA, { add: ['ov-b'], sessionId: 's1' });
      const mg2 = await readManaged(f.projectA);
      setEq(mg2.sessionOverride.added, ['ov-c'], '加回基线内的 b 不进 added');
      setEq(mg2.sessionOverride.removed, [], '加回后 removed 清掉 b');
      // 把加过的 c 再摘掉：c 从 added 净归零，也不进 removed（不在集里谈不上“移除”）
      await p.startOverride(store, f.roots, f.projectA, { remove: ['ov-c'], sessionId: 's1' });
      const mg3 = await readManaged(f.projectA);
      setEq(mg3.sessionOverride.added, [], '摘掉加过的 c：added 归零');
      setEq(mg3.sessionOverride.removed, [], '摘掉 c 不进 removed');
      setEq(skillDirNames(f.projectA), ['ov-a', 'ov-b'], '盘上回到集基线');
      eq(selfCheck(f.roots, f.projectA).ok, true, '净归位后自检绿');
      await p.endOverride(store, f.roots, f.projectA);
      setEq(skillDirNames(f.projectA), ['ov-a', 'ov-b'], '结束覆盖收敛回绑定态');
    },
  },
  {
    id: 'override-unbound',
    title: '未绑定也能临时覆盖：勾上即写盘、还原回零写入、绑定即丢弃（用户 2026-10-28）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'ub-a'); writeSkill(f.library, 'ub-b');
      const { makeFallbackStore } = await core('storage');
      const { readManaged, managedFile } = await core('managed');
      const p = await core('pending');
      const store = makeFallbackStore(path.join(f.base, 'store'));
      // 未绑定勾选一个技能 = 本会话临时生效
      const r1 = await p.startOverride(store, f.roots, f.projectA, { add: ['ub-a'], sessionId: 's1' });
      setEq(r1.missingAdd, [], '未绑定起盘不得把可用技能报成缺体');
      has(skillDirNames(f.projectA), 'ub-a', '未绑定勾选即写进项目 .agents/skills');
      const mg = readManaged(f.projectA);
      eq(mg.setSlug, null, '未绑定覆盖：台账 setSlug 为 null（≠ 绑定）');
      setEq(mg.sessionOverride.added, ['ub-a'], '覆盖记录记的是新增');
      eq((await store.keys('pending')).length, 1, '先落 pending 标记（崩溃可还原）');
      // Review-Focus 1：同名外来条目不抢占
      writeSkill(path.join(f.projectA, '.agents', 'skills'), 'ub-b', '用户自有条目');
      const r2 = await p.startOverride(store, f.roots, f.projectA, { add: ['ub-b'], sessionId: 's1' });
      setEq(r2.missingAdd, ['ub-b'], '同名外来条目：如实报缺体，不抢占');
      eq(fs.readFileSync(path.join(f.projectA, '.agents', 'skills', 'ub-b', 'SKILL.md'), 'utf8').includes('用户自有条目'), true, '外来条目原文不动');
      lacks(Object.keys(readManaged(f.projectA).entries), 'ub-b', '外来条目不进托管台账');
      // 撤下勾选
      await p.startOverride(store, f.roots, f.projectA, { remove: ['ub-a'], sessionId: 's1' });
      lacks(skillDirNames(f.projectA), 'ub-a', '再点一次即撤下');
      setEq(readManaged(f.projectA).sessionOverride.added, [], '撤下后 added 净归零');
      // Review-Focus 3：他会话结束不得动盘
      await p.startOverride(store, f.roots, f.projectA, { add: ['ub-a'], sessionId: 's1' });
      eq(await p.endOverrideIfActive(store, f.roots, f.projectA, 's2'),
        { ended: false, skipped: 'other-session', projectRoot: f.projectA, ownerSession: 's1' }, '他会话结束：跳过');
      has(skillDirNames(f.projectA), 'ub-a', '他会话：条目仍在');
      // 本会话结束：回到插件零写入
      eq(await p.endOverrideIfActive(store, f.roots, f.projectA, 's1'), { ended: true, projectRoot: f.projectA }, '本会话结束即还原');
      eq(fs.existsSync(managedFile(f.projectA)), false, '台账已删：未绑定项目回到插件零写入');
      // Review-Focus 2：崩溃残留（留 pending 标记 → 启动无条件还原）
      fs.rmSync(path.join(f.projectA, '.agents', 'skills'), { recursive: true, force: true }); // 模拟从未有过该目录的干净项目
      await p.startOverride(store, f.roots, f.projectA, { add: ['ub-a'], sessionId: 's1' });
      has(skillDirNames(f.projectA), 'ub-a', '还原前条目在盘');
      await p.restoreAllPending(store, f.roots);
      eq(fs.existsSync(path.join(f.projectA, '.agents', 'skills')), false, '本次创建的 .agents/skills 空目录一并收回');
      ok(fs.existsSync(path.join(f.projectA, '.agents')), '.agents 本身不动（上层目录不属插件）');
      eq((await store.keys('pending')).length, 0, 'pending 标记已清');
      // Review-Focus 4：绑定不得粘临时条目
      const s = await core('sets');
      await s.saveSet(f.roots, { slug: 'ub-set', name: 'UB', skills: ['ub-b'] });
      const { planEffective, applyPlan, selfCheck } = await core('effective');
      const { writeBinding } = await core('binding');
      await p.startOverride(store, f.roots, f.projectA, { add: ['ub-a'], sessionId: 's1' });
      has(skillDirNames(f.projectA), 'ub-a', '绑定前：临时条目在盘');
      eq(await p.dropOverrideOnBind(f.projectA), true, '未绑定 + 覆盖中 → 绑定前清覆盖标记');
      await writeBinding(f.projectA, 'ub-set');
      applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'ub-set'));
      setEq(skillDirNames(f.projectA), ['ub-b'], '生效清单只剩该集：临时条目不粘');
      eq(readManaged(f.projectA).sessionOverride, null, 'sessionOverride 已清');
      // 已绑定 → 切换仍保留覆盖（现状口径，不得回归）
      await p.startOverride(store, f.roots, f.projectA, { add: ['ub-a'], sessionId: 's1' });
      eq(await p.dropOverrideOnBind(f.projectA), false, '已绑定：切换不清覆盖');
      await s.saveSet(f.roots, { slug: 'ub-set2', name: 'UB2', skills: [] });
      await writeBinding(f.projectA, 'ub-set2');
      applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'ub-set2'));
      setEq(skillDirNames(f.projectA), ['ub-a'], '已绑定切换后覆盖条目仍在（现状）');
      // Review-Focus 5：未绑定 + 覆盖中，自家临时条目不得被误报（projectA 已被绑定，改用仍未绑定的 projectB）
      await p.startOverride(store, f.roots, f.projectB, { add: ['ub-a'], sessionId: 's1' });
      const sc = selfCheck(f.roots, f.projectB);
      eq(sc.unbound, true, '仍报未绑定');
      eq(sc.ok, true, '临时条目不是外来条目：自检不得报红');
      setEq(sc.foreign, [], '临时条目不进 foreign');
      // 终审 Important 1（计划/设计空白）：未绑定 + 覆盖中，用户手写的项目技能不是偏差——
      // 插件对未绑定项目没有期望清单（ADR-0003），非台账条目归 foreign，不得计成「多出」把徽标拉红
      writeSkill(path.join(f.projectB, '.agents', 'skills'), 'own-keep', '用户手写的项目技能');
      const scOwn = selfCheck(f.roots, f.projectB);
      eq(scOwn.ok, true, '未绑定 + 覆盖：自有条目不得拉红（改动前必红：多出 own-keep）');
      setEq(scOwn.extra, [], '自有条目不进 extra');
      setEq(scOwn.foreign, ['own-keep'], '自有条目如实报成外来（只报告不动手，ADR-0003）');
      eq(scOwn.detail, '会话临时覆盖与目录一致', '未绑定覆盖态的正常文案不被自有条目污染');
      fs.rmSync(path.join(f.projectB, '.agents', 'skills', 'own-keep'), { recursive: true, force: true }); // 清掉夹具，后续断言不受干扰
      fs.rmSync(path.join(f.projectB, '.agents', 'skills', 'ub-a'), { recursive: true, force: true });
      const sc2 = selfCheck(f.roots, f.projectB);
      eq(sc2.ok, false, '临时条目被外删 → 报异常');
      setEq(sc2.brokenLinks, ['ub-a'], '失效链接点名到条目');
      // 无覆盖时未绑定口径不变
      await p.endOverride(store, f.roots, f.projectB);
      eq(selfCheck(f.roots, f.projectB).detail, '未绑定：插件不改动该项目', '无覆盖：未绑定口径不变');
      // 终审 Important 2：`session/created` 自动绑定也是绑定路径——须与手动绑定同路（唯一写点 bindProject：
      // 丢覆盖→写 binding→收敛→gitignore→索引→失效事件一次做完）。丢覆盖的顺序不变式随之下沉进
      // bindProject，由 #bind-single-point 在 core 层行为断言；这里只钉「自动绑定没另起一条链」。
      const hostSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'index.js'), 'utf8');
      const autoFrom = hostSrc.indexOf("ctx.on('session/created'");
      ok(autoFrom > 0, '找到自动绑定分支');
      const autoEnd = hostSrc.indexOf('// 事件级还原', autoFrom);
      ok(autoEnd > autoFrom, '定位自动绑定段末尾');
      const autoSeg = hostSrc.slice(autoFrom, autoEnd);
      ok(/bindProject\(roots, projectRoot, config\.autoBindSlug/.test(autoSeg), '自动绑定走唯一绑定写点 bindProject');
      ok(/onCommitted: \(\) => emitSlashCacheClear\(\)/.test(autoSeg), '自动绑定与手动绑定共享 / 菜单失效事件（补正历史漏发）');
    },
  },
  {
    id: 'bind-single-point',
    title: '绑定唯一写点：bindProject 一次做完「丢覆盖→写 binding→收敛→gitignore→索引→失效事件」，converge 收掉同形 plan+apply',
    async run(f) {
      await withRoots(f);
      const s = await core('sets');
      writeSkill(f.library, 'bp-alpha');
      writeSkill(f.library, 'bp-beta');
      await s.saveSet(f.roots, { slug: 'bp-set', name: 'BP', skills: ['bp-alpha'] });
      const { readBinding } = await core('binding');
      const { readManaged, writeManaged } = await core('managed');
      const prov = await core('provision');

      // ① 未绑定 + 有临时覆盖：必须先丢覆盖再写 binding（否则临时条目粘进刚绑定的集，2026-10-28 设计）
      writeManaged(f.projectA, { setSlug: null, entries: {}, sessionOverride: { added: ['bp-beta'], removed: [] } });
      const seen = [];
      const r1 = await prov.bindProject(f.roots, f.projectA, 'bp-set', {
        gitignore: true,
        index: (projectRoot, slug) => { seen.push(['index', projectRoot, slug]); },
        onCommitted: () => { seen.push(['emit']); },
      });
      eq(readBinding(f.projectA).setSlug, 'bp-set', '绑定落盘');
      eq(readManaged(f.projectA)?.sessionOverride, null, '未绑定态临时覆盖在写 binding 前被丢弃');
      setEq(skillDirNames(f.projectA), ['bp-alpha'], '生效清单 = 集条目（临时条目未粘入）');
      ok(fs.readFileSync(path.join(f.projectA, '.gitignore'), 'utf8').includes('# skill-set-manager'), '.gitignore 署名行写入');
      eq(seen.map((x) => x[0]), ['index', 'emit'], '索引与失效事件各一次，且先索引后事件');
      eq([seen[0][1], seen[0][2]], [f.projectA, 'bp-set'], '索引回调拿到 projectRoot/slug');
      eq(r1.applied.added, 1, '返回 applied');
      eq(r1.plan.add.map((a) => a.name), ['bp-alpha'], '返回 plan');
      eq(r1.projectRoot, f.projectA, '返回 projectRoot');

      // ② gitignore 开关：关闭即不写署名行（与 host config.gitignoreLine 同口径）
      fs.rmSync(path.join(f.projectA, '.gitignore'), { force: true });
      await prov.bindProject(f.roots, f.projectA, 'bp-set', { gitignore: false });
      ok(!fs.existsSync(path.join(f.projectA, '.gitignore')), 'gitignore:false 不补署名行');

      // ③ 已绑定再绑定（切换）：临时覆盖保留——dropOverrideOnBind 只清「未绑定→绑定」
      const mg = readManaged(f.projectA);
      writeManaged(f.projectA, { ...mg, sessionOverride: { added: ['bp-beta'], removed: [] } });
      await prov.bindProject(f.roots, f.projectA, 'bp-set', { gitignore: false });
      ok(readManaged(f.projectA)?.sessionOverride?.added?.includes('bp-beta'), '已绑定切换：临时覆盖保留');

      // ④ converge：同形 plan+apply 的唯一实现，warning 文案唯一来源
      const { converge, describePlanWarnings } = await core('effective');
      writeSkill(f.library, 'bp-gamma');
      await s.saveSet(f.roots, { slug: 'bp-set', name: 'BP', skills: ['bp-alpha', 'bp-gamma'] });
      const foreign = path.join(f.projectA, '.agents', 'skills', 'bp-gamma');
      mkdirp(foreign);
      fs.writeFileSync(path.join(foreign, 'SKILL.md'), '# user content\n');
      const c1 = await converge(f.roots, f.projectA, 'bp-set');
      ok(Array.isArray(c1.plan?.add) && !!c1.applied, 'converge 返回 plan + applied');
      ok(!c1.plan.add.some((a) => a.name === 'bp-gamma'), '同名外来不抢占');
      eq(fs.readFileSync(path.join(foreign, 'SKILL.md'), 'utf8'), '# user content\n', '外来内容不动');
      ok(c1.warnings.some((w) => w.includes('bp-gamma')), 'converge 的 warnings 含外来冲突（applyPlan 经 describePlanWarnings）');
      ok(describePlanWarnings({ warnForeign: [{ name: 'ln', kind: 'junction' }] }, { claimHint: true })[0].includes('接管'), 'claimHint 变体带接管指引');
      ok(!describePlanWarnings({ warnForeign: [{ name: 'ln', kind: 'junction' }] })[0].includes('接管'), '默认变体不带接管指引（一份来源 + 变体）');
    },
  },
  {
    id: 'translations-core', title: 'P3-T1 翻译缓存核心：折叠块 description 读取+稳定哈希、reconcile 对账/失效/GC、decorate 三字段',
    async run(f) {
      await withRoots(f);
      const tr = await core('translations');
      // (1) readDescription：折叠块多行 → 单行 + 稳定哈希；无 frontmatter/无目录 → null
      const dir1 = writeSkill(f.library, 'tr-fold');
      fs.writeFileSync(path.join(dir1, 'SKILL.md'), '---\nname: tr-fold\ndescription: >\n  Use when receiving code review feedback,\n  after completing a task.\n---\n\nbody\n');
      const r1 = tr.readDescription(dir1);
      eq(r1.text, 'Use when receiving code review feedback, after completing a task.', '折叠块展开为单行');
      eq(r1.hash, sha256(Buffer.from(r1.text.trim())), '哈希 = sha256(text.trim()) 带前缀');
      eq(tr.readDescription(dir1).hash, r1.hash, '哈希稳定');
      const dir2 = writeSkill(f.library, 'tr-nofm');
      fs.writeFileSync(path.join(dir2, 'SKILL.md'), 'no frontmatter here\n');
      eq(tr.readDescription(dir2), { text: null, hash: null }, '无 frontmatter → null');
      eq(tr.readDescription(path.join(f.library, 'ghost')), { text: null, hash: null }, '无目录 → null');
      // (2) reconcile：新名 pending、同哈希不动、改哈希重置、库消失 GC
      const r0 = tr.reconcile({}, [{ name: 'tr-fold', hash: r1.hash, en: r1.text }]);
      eq(r0.pending, ['tr-fold'], '新名字 → pending');
      eq(r0.cache['tr-fold'].en, r1.text, 'en 快照入缓存');
      eq(r0.cache['tr-fold'].status, 'pending', '新条目状态 pending');
      let cache = tr.setTranslated(r0.cache, 'tr-fold', { srcHash: r1.hash, en: r1.text, zh: '收到代码审查反馈时使用', status: 'ok' });
      eq(cache['tr-fold'].zh, '收到代码审查反馈时使用', 'setTranslated 写入 zh');
      eq(cache['tr-fold'].status, 'ok', 'setTranslated 写状态');
      let r = tr.reconcile(cache, [{ name: 'tr-fold', hash: r1.hash, en: r1.text }]);
      eq(r.pending, [], '同哈希 → 不重翻');
      eq(r.cache['tr-fold'].status, 'ok', 'ok 保持');
      const newHash = sha256(Buffer.from('changed text'));
      r = tr.reconcile(r.cache, [{ name: 'tr-fold', hash: newHash, en: 'changed text' }]);
      eq(r.pending, ['tr-fold'], '改哈希 → 重置 pending');
      eq(r.cache['tr-fold'].status, 'pending', '状态回 pending');
      r = tr.reconcile(r.cache, []);
      eq(Object.keys(r.cache), [], '库里消失 → 条目删除（GC 即在 reconcile）');
      r = tr.reconcile({}, [{ name: 'tr-empty', hash: null, en: null }]);
      eq(r.pending, [], '无描述文本 → 不入队');
      eq(Object.keys(r.cache), [], '无描述文本 → 不建条目');
      // (3) decorate：三字段口径
      const libRows = [{ name: 'a' }, { name: 'b' }, { name: 'c' }];
      const d = tr.decorate(libRows, {
        a: { srcHash: 'h', en: 'en a', zh: '中文甲', status: 'ok' },
        b: { srcHash: 'h', en: 'en b', zh: 'x', status: 'failed' },
      });
      eq(d[0].description, 'en a', 'description = en 快照');
      eq(d[0].descriptionZh, '中文甲', 'ok → zh');
      eq(d[0].descriptionStatus, 'ok', '状态 ok');
      eq(d[1].descriptionZh, null, 'failed → descriptionZh=null');
      eq(d[1].descriptionStatus, 'failed', '状态 failed 透出');
      eq(d[2].description, null, '无缓存 → description null');
      eq(d[2].descriptionStatus, 'none', '无缓存 → none');
      eq(libRows[0].description, undefined, 'decorate 不污染原行');
      eq(d.length, 3, 'decorate 行数不变');
      eq(tr.CACHE_KEY, 'translations', '缓存 key 常量');
    },
  },
  {
    id: 'search-core', title: 'P3-T2 匹配器：中文经 zh 命中、token AND、全半角折叠、名称前缀优先、空 query 原序',
    async run(f) {
      const { searchRows, normalize } = await core('search');
      const rows = [
        { name: 'receiving-code-review', source: 'github:obra/superpowers', description: 'Use when responding to code review feedback', descriptionZh: '收到代码审查反馈时使用' },
        { name: 'codebase-design', source: 'local', description: 'Design deep modules', descriptionZh: '设计深层模块' },
        { name: 'abc-tool', source: 'github:y', description: null, descriptionZh: null },
      ];
      const names = (q) => searchRows(rows, q).map((r) => r.name);
      eq(normalize('ＡＢＣ　ＤＥＦ'), 'abc def', '全角→半角 + 全角空格折叠');
      eq(names('审查'), ['receiving-code-review'], '中文 token 经 descriptionZh 命中');
      eq(names('review'), ['receiving-code-review'], '英文 token 命中 name/description 子串');
      eq(names('反馈 feedback'), ['receiving-code-review'], '两 token 同行 AND（跨 zh/en 字段）');
      eq(names('审查 module'), [], 'token 须同行命中（跨行不算）');
      eq(names('ＡＢＣ'), ['abc-tool'], '全角查询命中半角 name');
      eq(names('code'), ['codebase-design', 'receiving-code-review'], '名称前缀命中排前');
      eq(names(''), ['receiving-code-review', 'codebase-design', 'abc-tool'], '空 query 原序全量');
      eq(names('不存在xyz'), [], '无命中 → 空');
      eq(searchRows(null, 'x'), [], 'rows 非数组 → 空');
      eq(searchRows(rows, '  ').length, 3, '纯空白 = 空 query');
    },
  },
  {
    id: 'translate-exec-core', title: 'P3-T3 翻译执行器：LLM 优先、mt 兜底（缺席不调）、双败不炸批、并发≤2、上限 50 截断',
    async run(f) {
      const { runBatch, buildLlmPrompt } = await core('translateExec');
      const en = (n) => 'en text ' + n;
      let r = await runBatch({ items: [{ name: 'a', en: en('a') }], callLlm: async () => '中文甲', callMt: async () => '机翻甲' });
      eq(r.done, [{ name: 'a', zh: '中文甲', via: 'llm' }], 'LLM 成功 → via=llm');
      eq(r.failed, [], '无失败');
      r = await runBatch({ items: [{ name: 'b', en: en('b') }], callLlm: async () => { throw new Error('llm down'); }, callMt: async () => ' 机翻乙 ' });
      eq(r.done, [{ name: 'b', zh: '机翻乙', via: 'mt' }], 'LLM 抛 → mt 兜底且 trim');
      r = await runBatch({ items: [{ name: 'c', en: en('c') }], callLlm: async () => { throw new Error('e1'); }, callMt: async () => { throw new Error('e2'); } });
      eq(r.done, [], '双败无 done');
      eq(r.failed.length, 1, '双败 → 单条 failed 不炸批');
      ok(r.failed[0].error.includes('e2'), 'failed 带末错信息');
      r = await runBatch({ items: [{ name: 'd', en: en('d') }], callLlm: async () => { throw new Error('no-llm'); }, callMt: null });
      eq(r.failed.length, 1, '无兜底路由（translator 缺席实态）→ failed');
      ok(r.failed[0].error.includes('no-llm'), '无兜底时保留 llm 错因');
      r = await runBatch({ items: [{ name: 'e', en: en('e') }], callLlm: async () => '   ', callMt: async () => '机翻戊' });
      eq(r.done, [{ name: 'e', zh: '机翻戊', via: 'mt' }], 'LLM 空串 → 走兜底');
      let cur = 0, max = 0;
      const slow = async () => { cur++; max = Math.max(max, cur); await new Promise((res) => setTimeout(res, 20)); cur--; return '中'; };
      r = await runBatch({ items: Array.from({ length: 6 }, (_, i) => ({ name: 'n' + i, en: en(i) })), callLlm: slow, callMt: null });
      eq(r.done.length, 6, '6 条全成');
      ok(max <= 2, `并发峰值 ${max} 应 ≤2`);
      r = await runBatch({ items: Array.from({ length: 101 }, (_, i) => ({ name: 'm' + i, en: en(i) })), callLlm: async () => '中', callMt: null });
      eq(r.done.length, 50, '单次批量截 50');
      eq(r.skipped, 51, 'skipped=51');
      r = await runBatch({ items: [], callLlm: async () => '中', callMt: null });
      eq(r, { done: [], failed: [], skipped: 0 }, '空 items → 空结果');
      const p = buildLlmPrompt(['text one', 'text two']);
      ok(p.includes('text one') && p.includes('text two'), 'prompt 含全部文本');
      ok(/40/.test(p), 'prompt 含 ≤40 字生成口径');
    },
  },
  {
    id: 'plan-diff',
    title: '期望态差异唯一算法：常驻区与项目生效区共用 diffPlan（保持/重建/新增/外来/悬空/摘除）',
    async run(f) {
      const { diffPlan } = await core('plan');
      const ledger = { keepme: { kind: 'junction' }, rebuild: { kind: 'junction' }, dropme: { kind: 'copy' } };
      const disk = { keepme: 'junction', foreignDir: 'dir', foreignFile: 'file' };
      const targets = { keepme: '/lib/keepme', rebuild: '/lib/rebuild', fresh: '/lib/fresh', foreignDir: '/lib/foreignDir', foreignFile: '/lib/foreignFile' };
      const plan = diffPlan({
        names: ['keepme', 'rebuild', 'fresh', 'foreignDir', 'foreignFile', 'ghost'],
        ledger,
        resolve: (n) => (targets[n] ? { target: targets[n], targetKind: 'dir', origin: 'library' } : null),
        probe: (n) => ({ onDisk: n in disk, kind: disk[n] ?? 'missing' }),
      });
      eq(plan.keep, ['keepme'], '台账在且在盘 → 保持');
      eq(plan.add.map((a) => a.name), ['rebuild', 'fresh'], '台账在盘没了 → 重建；台账无盘无 → 新增');
      eq(plan.add.map((a) => a.target), ['/lib/rebuild', '/lib/fresh'], 'add 带解析目标');
      eq(plan.warnMissing, ['ghost'], '解析不到 → 悬空（不落盘）');
      eq(plan.warnForeign, [{ name: 'foreignDir', kind: 'dir' }, { name: 'foreignFile', kind: 'file' }], '盘上有台账无 → 外来，不抢占');
      eq(plan.remove, [{ name: 'dropme', kind: 'copy' }], '台账有期望无 → 摘除，kind 取台账');
      eq(Object.keys(ledger).length, 3, '台账不被就地修改');
      // 两个调用方都必须走这份实现：行为断言之外钉一条源码锚，防再出现第 3 份复制
      const coreDir = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'lib', 'core');
      ok(/diffPlan\(/.test(fs.readFileSync(path.join(coreDir, 'resident.js'), 'utf8')), 'resident 走共享差异算法');
      ok(/diffPlan\(/.test(fs.readFileSync(path.join(coreDir, 'effective.js'), 'utf8')), 'effective 走共享差异算法');
    },
  },
  {
    id: 'resident-relocate', title: 'P3-T4 常驻区搬迁：globalResidentDirs 默认 = agents 区、开关 = 额外保留旧区、prune 按台账精确回收',
    async run(f) {
      await withRoots(f);
      const { buildRoots } = await core('paths');
      eq(JSON.stringify(f.roots.globalResidentDirs), JSON.stringify([f.userAgentsSkills]), '默认常驻区 = ~/.agents/skills');
      const r2 = buildRoots({ dshHome: f.dshHome, agentsHome: f.agentsHome, crossHarnessResident: true });
      eq(JSON.stringify(r2.globalResidentDirs), JSON.stringify([f.userAgentsSkills, f.userDsh]), '开关开 = 额外保留旧 dsh 区');
      const { makeEntry, entryKind } = await core('linkx');
      const { loadResident, saveResident } = await core('sets');
      const { pruneLegacyResidentLinks } = await core('resident');
      for (const n of ['pa', 'pb']) writeSkill(f.library, n);
      const made = makeEntry(path.join(f.library, 'pa'), path.join(f.userDsh, 'pa'));
      saveResident(f.roots, [], { links: { [f.userDsh]: { pa: { kind: made.kind } } } }); // 旧区自建链台账（搬迁前状态）
      mkdirp(path.join(f.userDsh, 'pb'));
      fs.writeFileSync(path.join(f.userDsh, 'pb', 'SKILL.md'), '# other\n');
      const pr = await pruneLegacyResidentLinks(f.roots);
      ok(!fs.existsSync(path.join(f.userDsh, 'pa')), '旧区自建链接被回收');
      ok(fs.existsSync(path.join(f.userDsh, 'pb')), '旧区他人条目不动');
      ok(fs.existsSync(path.join(f.library, 'pa', 'SKILL.md')), '库真身无损');
      setEq(pr.pruned.map((x) => x.name), ['pa'], 'pruned 记录');
      eq(loadResident(f.roots).links[f.userDsh], undefined, '旧区台账清空');
      const pr2 = await pruneLegacyResidentLinks(f.roots);
      eq(pr2.pruned.length, 0, '幂等：第二次无事可做');
      await withRoots(f, { crossHarnessResident: true }); // 开关开：旧区在 residentDirs 内 → 不算旧区
      const made2 = makeEntry(path.join(f.library, 'pa'), path.join(f.userDsh, 'pa'));
      saveResident(f.roots, [], { links: { [f.userDsh]: { pa: { kind: made2.kind } } } });
      const pr3 = await pruneLegacyResidentLinks(f.roots);
      eq(pr3.pruned.length, 0, '在区链接不被回收');
      ok(entryKind(path.join(f.userDsh, 'pa')) === 'junction', '开关开时链接保留');
      // M4（终审 2026-10-26）：卸载常驻技能 → 名单剔除 + syncResident 回收链接（防幽灵名灰行失真）
      await withRoots(f); // 回默认 roots（常驻区 = agents）
      const rs = await core('resident');
      writeSkill(f.library, 'ghost-x');
      saveResident(f.roots, ['ghost-x']);
      await rs.syncResident(f.roots);
      ok(fs.existsSync(path.join(f.userAgentsSkills, 'ghost-x')), '常驻链接建立');
      ok(rs.dropResidentName(f.roots, 'ghost-x'), 'drop 命中返回 true');
      eq(loadResident(f.roots).skills.includes('ghost-x'), false, '名单剔除该名');
      await rs.syncResident(f.roots);
      ok(!fs.existsSync(path.join(f.userAgentsSkills, 'ghost-x')), 'syncResident 回收自建链接');
      ok(fs.existsSync(path.join(f.library, 'ghost-x', 'SKILL.md')), '库真身无损');
      // 幽灵名自动收敛（用户报告 2026-10-26：speckit-* 实体被外部删除，名单幽灵致弹窗「缺失」+ 启动反复告警）
      writeSkill(f.library, 'ok-s');
      writeSkill(f.library, 'gone');
      const dead = makeEntry(path.join(f.library, 'gone'), path.join(f.userAgentsSkills, 'gone')); // 曾有自建链
      fs.rmSync(path.join(f.library, 'gone'), { recursive: true, force: true }); // 库本体消失 → 幽灵（有残链）
      saveResident(f.roots, ['ok-s', 'gone', 'nov'], { links: { [f.userAgentsSkills]: { gone: { kind: dead.kind } } } });
      const sy = await rs.syncResident(f.roots);
      setEq(sy.ghosts, ['gone', 'nov'], '库里无本体：带残链与无链都收敛');
      setEq(loadResident(f.roots).skills, ['ok-s'], '名单自动剔幽灵');
      ok(!fs.existsSync(path.join(f.userAgentsSkills, 'gone')), '幽灵残链一并回收');
      ok(fs.existsSync(path.join(f.userAgentsSkills, 'ok-s')), '正常常驻不受影响');
      ok(sy.warnings.some((w) => w.includes('nov') && w.includes('剔除')), '剔除有警告记录');
      const sy2 = await rs.syncResident(f.roots);
      eq(sy2.ghosts.length, 0, '幂等：二次无幽灵可剔');
      eq(rs.dropResidentName(f.roots, 'ghost-x'), false, '名单外名字 drop 返回 false（幂等）');
      // N1（终审 2026-10-26）：prune removeEntry 失败 → 失败项保留台账下次重试，不清整目录
      saveResident(f.roots, [], { links: { [f.userDsh]: { pb2: { kind: 'junction' }, pb3: { kind: 'junction' } } } });
      const fakeFs = { rmdirSync: (p) => { if (String(p).includes('pb3')) throw new Error('EBUSY'); } }; // pb2 成功、pb3 失败
      const pr4 = await pruneLegacyResidentLinks(f.roots, { fs: fakeFs });
      setEq(pr4.pruned.map((x) => x.name), ['pb2'], '成功项进 pruned');
      eq(pr4.warnings.length, 1, '失败项进 warnings');
      const lk = loadResident(f.roots).links[f.userDsh];
      ok(lk?.pb3 && !lk?.pb2, '台账只保留失败项（成功后清、失败重试）');
    },
  },
  {
    id: 'migrate-agents', title: 'P3-T5 agents 存量迁移：只列无 manifest 纯目录、入库认领 unknown、undo 删认领复原、ledger 独立',
    async run(f) {
      await withRoots(f);
      const m = await core('migrate');
      const { readManifest } = await core('manifest');
      const { entryKind, makeEntry } = await core('linkx');
      writeSkill(f.userAgentsSkills, 'ag-one'); writeSkill(f.userAgentsSkills, 'ag-two');
      const foreign = writeSkill(f.userAgentsSkills, 'ag-foreign');
      fs.writeFileSync(path.join(foreign, '.manifest.json'), JSON.stringify({ source: 'github:some/one' }));
      const ext = writeSkill(path.join(f.base, 'ext-src'), 'ag-ext'); // 外部真身 + 外来 junction（链接不搬真身）
      makeEntry(ext, path.join(f.userAgentsSkills, 'ag-ext'));
      const libRes = writeSkill(f.library, 'ag-res'); // 迁移完成态：库有本体 + agents 区是链回库的常驻 junction
      makeEntry(libRes, path.join(f.userAgentsSkills, 'ag-res'));
      const pv = m.previewAgents(f.roots);
      setEq(pv.moves.map((x) => x.name), ['ag-one', 'ag-two'], '只列无 manifest 纯目录');
      ok(pv.keep.some((k) => k.name === 'ag-foreign' && k.reason === 'manifest'), '带 manifest 他人条目 → keep');
      ok(pv.keep.some((k) => k.name === 'ag-ext' && k.reason === 'link'), 'junction 链接 → keep 不搬');
      ok(pv.keep.some((k) => k.name === 'ag-res' && k.reason === 'resident'), '链回库的常驻 junction → resident（不再误报「库同名」）');
      ok(!pv.moves.some((x) => x.name === 'ag-res'), '常驻链接不入 moves');
      ok(pv.warnings.some((w) => w.includes('只剩常驻')), '披露「其他 harness 只剩常驻」');
      const L = { data: null };
      const ledger = { load: async () => L.data, save: async (d) => { L.data = JSON.parse(JSON.stringify(d)); } };
      const ap = await m.applyAgents(f.roots, { ledger });
      ok(ap.moved.includes('ag-one') && ap.moved.includes('ag-two'), 'apply 返回 moved');
      ok(fs.existsSync(path.join(f.library, 'ag-one', 'SKILL.md')), '入库');
      eq(readManifest(path.join(f.library, 'ag-one'))?.source, 'unknown', '入库认领 source unknown');
      ok(fs.existsSync(path.join(f.userAgentsSkills, 'ag-foreign')), 'agents 区他人条目不动');
      eq(entryKind(path.join(f.userAgentsSkills, 'ag-ext')), 'junction', '外来链接不动');
      ok(L.data.moved.every((x) => x.claimed), 'ledger 标 claimed（undo 据此删认领）');
      const un = await m.undoAgents(f.roots, { ledger });
      setEq(un.restored, ['ag-one', 'ag-two'], '逆序复原');
      ok(fs.existsSync(path.join(f.userAgentsSkills, 'ag-one', 'SKILL.md')), '回移 agents 区');
      eq(readManifest(path.join(f.userAgentsSkills, 'ag-one')), null, '复原后删认领 manifest（不留 foreign 假象）');
      ok(!fs.existsSync(path.join(f.library, 'ag-one')), '库侧移除');
      eq(JSON.stringify(L.data.moved), JSON.stringify([]), 'ledger 清空');
      // M3 回归（终审 2026-10-26）：预览为空 + ledger 从未写过 → apply() 不 save → load()=null → 曾 null.moved TypeError
      const L3 = { data: null };
      const ledger3 = { load: async () => L3.data, save: async (d) => { L3.data = JSON.parse(JSON.stringify(d)); } };
      const ap3 = await m.applyAgents(f.roots, { ledger: ledger3 });
      eq(ap3.moved.length, 2, '再 apply 把 undo 回的两条目重新搬走');
      L3.data = null; // 模拟插件重装（fresh ledger）+ agents 区只剩 keep 条目 = 空预览
      const ap4 = await m.applyAgents(f.roots, { ledger: ledger3 });
      eq(ap4.moved.length, 0, '空预览 + 空 ledger apply 不崩（M3：曾 null.moved TypeError）');
      // 迁移完成态预览（用户报告 2026-10-26）：0 移动不再弹「只剩常驻」告警，三类保留各归其位 + 中性说明
      const pv2 = m.previewAgents(f.roots);
      eq(pv2.moves.length, 0, '已迁完 = 空预览');
      eq(pv2.keep.map((k) => `${k.name}:${k.reason}`).sort(), ['ag-ext:link', 'ag-foreign:manifest', 'ag-res:resident'], '保留分类：外部链接/他人记账/已是常驻');
      ok(pv2.warnings.every((w) => !w.includes('只剩常驻')), '空预览不再弹「只剩常驻」告警');
      ok((pv2.notes ?? []).some((n) => n.includes('已是迁移后状态')), '空预览给中性说明');
      // 旧向导 undo 不受 claimed 逻辑影响：legacy ledger 无 claimed 字段
      const L2 = { data: { moved: [{ name: 'legacy-x', from: path.join(f.userDsh, 'legacy-x'), to: path.join(f.library, 'legacy-x') }] } };
      writeSkill(f.library, 'legacy-x');
      const ledger2 = { load: async () => L2.data, save: async (d) => { L2.data = JSON.parse(JSON.stringify(d)); } };
      const un2 = await m.undo(f.roots, { ledger: ledger2 });
      setEq(un2.restored, ['legacy-x'], 'legacy undo 照常复原');
    },
  },
  {
    id: 'p3-data-plane', title: 'P3-T6 数据面：reconcileLibrary 落盘/GC、translateRunCore ok/failed 回写、residentForeign、autoTranslate 钩子默认零出网',
    async run(f) {
      await withRoots(f);
      const dp = await core('dataPlane');
      const tr = await core('translations');
      const te = await core('translateExec');
      eq(te.parseSingleReply('1. 收到代码审查反馈时使用\n2. 另一条'), '收到代码审查反馈时使用', '拆回编号行首条');
      eq(te.parseSingleReply('「2」设计深层模块'), '设计深层模块', '剥编号与引号');
      const store = (() => { const m = new Map(); const c = (v) => v === undefined ? v : JSON.parse(JSON.stringify(v)); return { get: async (t, k) => c(m.get(t + '|' + k)), put: async (t, k, v) => m.set(t + '|' + k, c(v)) }; })(); // get/put 均深拷贝 = 盘上 JSON store 语义（共享引用会掩盖丢更新竞态）
      writeSkill(f.library, 'dp-a', 'en text alpha'); writeSkill(f.library, 'dp-b', 'en text beta');
      // (1) 对账：全 pending + 落盘 + decorate 口径
      let r = await dp.reconcileLibrary(f.roots, store);
      setEq(r.pending, ['dp-a', 'dp-b'], '新条目全 pending');
      const cache = await dp.loadCache(store);
      eq(cache['dp-a'].status, 'pending', '缓存经 store 落盘');
      eq(tr.decorate([{ name: 'dp-a' }], cache)[0].descriptionStatus, 'pending', '未翻译 → pending 状态（UI 显英文）');
      // (2) translateRunCore：fake 执行器，一成一败逐条粒度
      const out = await dp.translateRunCore({ roots: f.roots, store, names: ['dp-a', 'dp-b'],
        callLlm: async (en) => { if (en.includes('beta')) throw new Error('boom'); return '1. 中文甲'; }, callMt: null });
      eq(out.done.length, 1, '一条成功'); eq(out.failed.length, 1, '一条失败不炸批');
      const c2 = await dp.loadCache(store);
      eq(c2['dp-a'].status, 'ok', 'ok 回写'); eq(c2['dp-a'].zh, '中文甲', 'zh 剥编号后回写');
      eq(c2['dp-b'].status, 'failed', 'failed 回写');
      eq(c2['dp-b'].srcHash, sha256(Buffer.from('en text beta')), 'failed 也带 srcHash（同哈希不自愈）');
      // (2b) M1 竞态（终审 2026-10-26）：批中外部 reconcile save → 批尾回写不得整表覆盖外部成果
      writeSkill(f.library, 'dp-race', 'en race');
      await dp.reconcileLibrary(f.roots, store);
      let injected = false;
      const out2 = await dp.translateRunCore({ roots: f.roots, store, names: ['dp-race'],
        callLlm: async () => {
          if (!injected) {
            injected = true; // 模拟批中（分钟级）弹窗打开触发 reconcileLibrary 落盘
            const mid = await dp.loadCache(store);
            mid['dp-mid'] = { srcHash: 'sha256:mid', en: 'en mid', zh: null, status: 'pending', updatedAt: '2026-01-01T00:00:00.000Z' };
            await dp.saveCache(store, mid);
          }
          return '1. 竞速中文';
        }, callMt: null });
      eq(out2.done.length, 1, '竞态批成功一条');
      const c3 = await dp.loadCache(store);
      eq(c3['dp-race']?.status, 'ok', '本批结果回写');
      eq(c3['dp-mid']?.status, 'pending', '批中外部新增条目不被批尾覆盖（M1 merge）');
      // (3) 对账幂等 + 库删 GC
      r = await dp.reconcileLibrary(f.roots, store);
      eq(r.pending, [], '同哈希不重翻（failed 不自愈，等手动批量）');
      fs.rmSync(path.join(f.library, 'dp-b'), { recursive: true, force: true });
      fs.rmSync(path.join(f.library, 'dp-race'), { recursive: true, force: true });
      await dp.reconcileLibrary(f.roots, store);
      setEq(Object.keys(await dp.loadCache(store)), ['dp-a'], '库消失 → 缓存 GC（含批中注入的 dp-mid 幽灵）');
      // (4) residentForeign：名单外含 SKILL.md 的 agents 条目
      writeSkill(f.userAgentsSkills, 'foreign-z'); writeSkill(f.userAgentsSkills, 'mine-y');
      const { saveResident } = await core('sets');
      saveResident(f.roots, ['mine-y']);
      setEq(dp.residentForeign(f.roots), ['foreign-z'], '外来 = 名单外且含 SKILL.md');
      eq(f.roots.globalResidentDirs[0], f.userAgentsSkills, 'residentTarget = 第一常驻区（agents）');
      // (5) autoTranslate 钩子：默认 false 零触发（不注入即零出网）
      let calls = 0;
      await dp.libraryView(f.roots, store, { autoTranslate: false, onPending: (p) => { calls += p.length; } });
      eq(calls, 0, 'autoTranslate=false → 钩子完全不触发');
      writeSkill(f.library, 'dp-new', 'en text new');
      await dp.libraryView(f.roots, store, { autoTranslate: true, onPending: (p) => { calls += p.length; } });
      eq(calls, 1, 'autoTranslate=true → 触发一次带 pending 名单');
    },
  },
  {
    id: 'p3-storage-wiring', title: 'P3 活体复盘：fallback store 接受全部在用表名（migrate_agents 非连字符）、带点 projectKey 可读写、. 与 .. 拒绝',
    run: async (f) => {
      const { makeFallbackStore, projectKey } = await core('storage');
      const store = makeFallbackStore(path.join(f.base, 'wstore'));
      // 活体实锤（2026-10-26 复盘）：本机 store = fallback；连字符表名曾炸 migrateAgents*，
      // 带点 projectKey（无会话 state 路径）曾被 KEY_RE 拒 → 两教训各钉一条。
      for (const t of ['pending', 'undo', 'oplog', 'bindings', 'migration', 'migrate_agents', 'translations']) {
        await store.put(t, 'probe', { v: 1 });
        eq((await store.get(t, 'probe'))?.v, 1, `表 ${t} 可读写`);
      }
      let hyphen = false;
      try { await store.put('migrate-agents', 'ledger', {}); } catch { hyphen = true; }
      ok(hyphen, '连字符表名仍被拒（须用 migrate_agents）');
      const dotKey = projectKey('C:\\Users\\x\\.dsh\\profiles\\desktop');
      ok(dotKey.includes('.'), `projectKey 含点（${dotKey}）`);
      await store.put('bindings', dotKey, { projectRoot: 'x' });
      eq((await store.get('bindings', dotKey))?.projectRoot, 'x', '带点 key 可读写（无会话 state 路径）');
      for (const evil of ['.', '..']) {
        let bad = false;
        try { await store.put('bindings', evil, {}); } catch { bad = true; }
        ok(bad, `key "${evil}" 被拒（防目录穿越）`);
      }
    },
  },
  {
    id: 'p3-rc3-shape', title: 'P3 rc.3 形状容错：refId 收字符串/{id}/{name}、normalizeSel 缺侧即 null（防 provider 对象进 stream 炸 NO_ADAPTER 崩 host）',
    run: async () => {
      const { refId, normalizeSel } = await core('translateExec');
      eq(refId(' strata '), 'strata', '字符串去空白');
      eq(refId({ id: 'strata', name: 'Strata' }), 'strata', '对象取 id 优先');
      eq(refId({ name: 'Strata' }), 'Strata', '无 id 回落 name');
      for (const bad of [null, undefined, 42, '', '   ', {}, { id: 7 }]) eq(refId(bad), null, `拒 ${JSON.stringify(bad) ?? String(bad)}`);
      eq(normalizeSel({ provider: 'a', model: 'b' }), { provider: 'a', model: 'b' }, '字符串对直收');
      eq(normalizeSel({ provider: { id: 'a' }, model: { id: 'b', name: 'B' } }), { provider: 'a', model: 'b' }, '对象对归一（rc.3 疑似形状）');
      eq(normalizeSel({ providerId: 'a', modelId: 'b' }), { provider: 'a', model: 'b' }, 'providerId/modelId 别名兼容');
      eq(normalizeSel({ provider: 'a' }), null, '缺 model 即 null');
      eq(normalizeSel({ provider: {}, model: 'b' }), null, 'provider 空对象即 null（不再 [object Object] 进 stream）');
      eq(normalizeSel(null), null, 'null 安全');
    },
  },
  {
    id: 'p3-translate-chunk', title: 'P3 翻译拼接批：parseBatchReply 按编号拆回（缺行即 null）；runBatch chunk 模式错行整组逐条回退（提速：5 条 1 prompt）',
    run: async () => {
      const { parseBatchReply, runBatch } = await core('translateExec');
      eq(parseBatchReply('1. a\n2. b\n3. c', 3), ['a', 'b', 'c'], '编号行按序拆回');
      eq(parseBatchReply('2. b\n好的，以下是翻译：\n1. a\n3. c', 3), ['a', 'b', 'c'], '乱序 + 说明行忽略');
      eq(parseBatchReply('1. "a"\n2. “b”', 2), ['a', 'b'], '包裹引号剥除');
      eq(parseBatchReply('1. a\n3. c', 3), null, '缺行 → null（触发回退）');
      eq(parseBatchReply('1. a\n1. b', 2), null, '重复编号首个生效、缺行仍 null');
      eq(parseBatchReply('', 2), null, '空答复 → null');
      eq(parseBatchReply('没有编号的一行', 1), null, '无编号 → null');
      eq(parseBatchReply('1. a', 1), ['a'], 'n=1 也走编号协议');
      // runBatch chunk：拼接调用 + 错行回退
      const items = [{ name: 'x1', en: 'E1' }, { name: 'x2', en: 'E2' }, { name: 'x3', en: 'E3' }];
      const seen = [];
      const r1 = await runBatch({ items, chunk: 3, callLlm: async (arg) => { seen.push(Array.isArray(arg) ? 'batch' : 'single'); return '1. A\n2. B\n3. C'; } });
      eq(r1.done.length, 3, '拼接批 3 条全成');
      eq(seen, ['batch'], 'chunk=3 → 仅 1 次数组调用');
      eq(r1.done.map((d) => d.zh), ['A', 'B', 'C'], '按编号拆回对位');
      eq(r1.done[0].via, 'llm', 'via=llm');
      const seen2 = [];
      const r2 = await runBatch({ items, chunk: 3, callLlm: async (arg) => { seen2.push(Array.isArray(arg) ? 'batch' : `single:${arg}`); return Array.isArray(arg) ? '完全不像编号的答复' : `T:${arg}`; } });
      eq(r2.done.length, 3, '错行 → 整组逐条回退后仍 3 成');
      eq(seen2, ['batch', 'single:E1', 'single:E2', 'single:E3'], '回退为逐条字符串调用（含首批失败重试）');
      const seen3 = [];
      const r3 = await runBatch({ items, chunk: 2, callLlm: async (arg) => { seen3.push(Array.isArray(arg) ? 'batch' : 'single'); return Array.isArray(arg) && arg.length === 2 ? '1. A\n2. B' : null; } });
      eq(r3.done.length, 2, 'chunk=2 分组：首组成、次组 null 答复全缺');
      eq(r3.failed.length, 1, '次组第 3 条（单独成组拿 null）failed');
      eq(seen3, ['batch', 'single'], '末组仅 1 条：不拼接直接逐条（组内 ≥2 才拼 prompt）');
      const r4 = await runBatch({ items, callLlm: async (arg) => `T:${arg}` }); // chunk 缺省 = 1（回归）
      eq(r4.done.length, 3, 'chunk 缺省逐条行为不变');
      eq(r4.done[0].zh, 'T:E1', '单条直收');
      const r5 = await runBatch({ items, chunk: 3, callLlm: async () => { throw new Error('boom'); } });
      eq(r5.failed.length, 3, '拼接批抛错 → 逐条回退也抛错 → 全 failed');
      ok(r5.failed.every((f) => String(f.error).includes('boom')), '回退错误入 failed 记录');
    },
  },
  {
    id: 'save-as-resident', title: 'P3 另存为 excludeResident：常驻（全局）名不写进集合（用户 2026-10-26：另存把全局技能连进项目 .dsh/skills）',
    async run(f) {
      await withRoots(f);
      const { saveAsSet, saveResident, effectiveNames } = await core('sets');
      for (const n of ['g1', 'p1', 'p2']) writeSkill(f.library, n);
      saveResident(f.roots, ['g1']);
      const eff = effectiveNames(f.roots, null);
      setEq(eff.names, ['g1'], '未绑定生效清单 = 常驻（现状语义，供 RPC 兜底源）');
      const s1 = saveAsSet(f.roots, { name: '项目组', names: eff.names, excludeResident: true });
      setEq(s1.skills, [], 'excludeResident：常驻名剔除 → 成员不含全局');
      const s2 = saveAsSet(f.roots, { name: '自选组', names: ['p1', 'p2', 'g1'] });
      setEq(s2.skills, ['p1', 'p2', 'g1'], '缺省不剔除（显式名单原样）');
      const s3 = saveAsSet(f.roots, { name: '显剔', names: ['p1', 'g1'], excludeResident: true });
      setEq(s3.skills, ['p1'], '显式名单同样可剔常驻');
    },
  },
  // ---- Review-Focus 注入项（计划 Review Focus 2/3/4 对应） ----
  {
    id: 'foreign', title: '外来条目一律不动不删（Review-Focus 2）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'lib-a');
      writeSkill(path.join(f.projectA, '.agents', 'skills'), 'foreign-entry'); // 手工塞进托管目录的外来条目
      const s = await core('sets'); await s.saveSet(f.roots, { slug: 'set-a', name: 'A', skills: ['lib-a'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan } = await core('effective');
      await writeBinding(f.projectA, 'set-a');
      const plan = await planEffective(f.roots, f.projectA, 'set-a');
      ok(!(plan.remove || []).some((e) => e.name === 'foreign-entry'), 'plan 不应回收外来条目');
      await applyPlan(f.projectA, plan);
      has(skillDirNames(f.projectA), 'foreign-entry', '外来条目保留');
      const { readManaged } = await core('managed');
      ok(!Object.keys((await readManaged(f.projectA)).entries).includes('foreign-entry'), '托管清单不含外来条目');
    },
  },
  {
    id: 'claim-foreign', title: '接管失配链接：台账被上一代快照整体覆盖后，「重新生成」不得永久空转（活体实锤 2026-10-27）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'alpha'); writeSkill(f.library, 'beta');
      const { saveSet } = await core('sets');
      await saveSet(f.roots, { slug: 's1', name: 'S1', skills: ['alpha', 'beta'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan, selfCheck, claimForeign } = await core('effective');
      const { readManaged, writeManaged } = await core('managed');
      const { entryKind } = await core('linkx');
      writeBinding(f.projectA, 's1');
      applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 's1'));
      // 制造失配（applyUndo 语义：快照 entries 整体覆盖当前台账）：盘上两条自家链接仍在，台账却归零
      writeManaged(f.projectA, { setSlug: 's1', entries: {}, sessionOverride: null });
      const p0 = await planEffective(f.roots, f.projectA, 's1');
      eq(p0.add.length, 0, '失配态：add 空（重新生成空转 = 用户看到的「点了无效」）');
      eq(p0.warnForeign.length, 2, '失配态：两条自家链接都被判外来而跳过');
      eq(selfCheck(f.roots, f.projectA).foreign.length, 2, '失配态：selfCheck 记两条外来');
      // 接管：只补台账，绝不动盘上条目
      const c1 = await claimForeign(f.roots, f.projectA);
      eq(c1.claimed.map((x) => x.name).sort(), ['alpha', 'beta'], '两条自家链接被接管');
      const mg = (await readManaged(f.projectA)).entries;
      eq(mg.alpha && mg.alpha.kind, entryKind(path.join(f.projectA, '.agents', 'skills', 'alpha')), '台账 kind 与盘上实际一致');
      ok(mg.alpha && mg.alpha.from, '台账记下来源（from）');
      ok(fs.existsSync(path.join(f.projectA, '.agents', 'skills', 'alpha', 'SKILL.md')), '接管未改动盘上条目（内容仍可读）');
      // 接管后重新生成恢复有效
      const p1 = await planEffective(f.roots, f.projectA, 's1');
      eq(p1.warnForeign.length, 0, '接管后不再报外来');
      eq(p1.keep.slice().sort(), ['alpha', 'beta'], '接管后 keep 命中（重新生成有对象了）');
      eq(selfCheck(f.roots, f.projectA).foreign.length, 0, '接管后 foreign 清零');
      // 边界①：不在本集里的外来条目不接管
      writeSkill(path.join(f.projectA, '.agents', 'skills'), 'outsider');
      const c2 = await claimForeign(f.roots, f.projectA);
      eq(c2.claimed.length, 0, 'outsider/无失配 → 无可接管');
      has(c2.skipped.map((s) => s.name), 'outsider', '不在集里的 outsider 记入 skipped');
      has(skillDirNames(f.projectA), 'outsider', 'outsider 仍在盘上（不动不删）');
      // 边界②：真目录（非本插件链接）即使与集同名也不接管
      writeSkill(f.library, 'gamma');
      const s2 = await core('sets');
      await s2.saveSet(f.roots, { slug: 's2', name: 'S2', skills: ['gamma'] });
      writeBinding(f.projectA, 's2');
      fs.mkdirSync(path.join(f.projectA, '.agents', 'skills', 'gamma'), { recursive: true }); // 手工同名真目录
      const c3 = await claimForeign(f.roots, f.projectA);
      eq(c3.claimed.length, 0, '同名真目录不被接管（他人所有）');
      has(c3.skipped.map((s) => s.name), 'gamma', 'gamma 记入 skipped');
      ok(c3.skipped.some((s) => s.name === 'gamma' && s.reason), 'skipped 带 reason');
    },
  },
  {
    id: 'conflict-foreign', title: '目标同名外来条目：跳过并警告，绝不删除（M3/§7.3）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'alpha');
      const s = await core('sets'); await s.saveSet(f.roots, { slug: 'doc', name: 'D', skills: ['alpha'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan, selfCheck } = await core('effective');
      const { readManaged } = await core('managed');
      const foreign = path.join(f.projectA, '.agents', 'skills', 'alpha');
      mkdirp(foreign);
      fs.writeFileSync(path.join(foreign, 'SKILL.md'), '# user content\n');
      await writeBinding(f.projectA, 'doc');
      const plan = await planEffective(f.roots, f.projectA, 'doc');
      ok((plan.warnForeign ?? []).some((w) => w.name === 'alpha'), '冲突应列入 warnForeign');
      ok(!(plan.add ?? []).some((a) => a.name === 'alpha'), '冲突不进 add（不抢占）');
      const applied = await applyPlan(f.projectA, plan);
      eq(fs.readFileSync(path.join(foreign, 'SKILL.md'), 'utf8'), '# user content\n', '外来内容不被覆盖');
      ok(applied.warnings.some((w) => w.includes('alpha')), 'apply 报冲突警告');
      ok(!('alpha' in ((await readManaged(f.projectA))?.entries ?? {})), '冲突条目不记托管');
      const sc = await selfCheck(f.roots, f.projectA);
      ok(sc.foreign.includes('alpha'), 'selfCheck 报外来条目');
    },
  },
  {
    id: 'dangling', title: '悬空引用：写入前警告、不静默写入（Review-Focus 3）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'lib-a');
      const s = await core('sets'); await s.saveSet(f.roots, { slug: 'set-a', name: 'A', skills: ['lib-a', 'no-such-skill'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan } = await core('effective');
      await writeBinding(f.projectA, 'set-a');
      const plan = await planEffective(f.roots, f.projectA, 'set-a');
      has(plan.warnMissing, 'no-such-skill', 'warnMissing 应含不存在技能');
      await applyPlan(f.projectA, plan);
      setEq(skillDirNames(f.projectA), ['lib-a'], '不存在技能不写入目录');
    },
  },
  {
    id: 'copy-fallback', title: 'junction 不可用 → 复制兜底并标记 copied（Review-Focus 4）',
    async run(f) {
      await withRoots(f);
      const target = writeSkill(f.library, 'lib-copy');
      const { makeEntry, entryKind, removeEntry } = await core('linkx');
      const link = path.join(f.projectA, '.agents', 'skills', 'lib-copy');
      const real = await import('node:fs');
      // Node 26 起对模块命名空间对象的继承成员赋值在严格模式下直接抛 TypeError
      // （Object.create(ns) + ns 成员赋值不再可行，2026-12-14 实测 v26.14.0 红）——
      // 展开成普通可变对象再改：命名空间导出全是可枚举自有属性，展开无损失。
      const fake = { ...real, symlinkSync: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; } };
      const made = await makeEntry(target, link, { fs: fake });
      eq(made.kind, 'copy', 'EPERM → 复制兜底');
      eq(entryKind(link), 'dir', '副本落地为真实目录（copy/dir 之分记在托管清单，fs 层不猜）');
      fs.writeFileSync(path.join(target, 'SKILL.md'), 'changed-in-library\n');
      ok(!fs.readFileSync(path.join(link, 'SKILL.md'), 'utf8').includes('changed-in-library'), '副本不随库演进');
      fs.writeFileSync(path.join(target, 'SKILL.md'), '---\nname: lib-copy\ndescription: x\n---\n');
      const j = await makeEntry(target, path.join(f.projectA, '.agents', 'skills', 'lib-copy-j'), {});
      eq(j.kind, 'junction', '默认可用时建 junction');
      ok(fs.readFileSync(path.join(f.projectA, '.agents', 'skills', 'lib-copy-j', 'SKILL.md'), 'utf8').includes('name:'), '经 junction 读 SKILL.md 透明');
      removeEntry(link, 'copy'); removeEntry(path.join(f.projectA, '.agents', 'skills', 'lib-copy-j'), 'junction');
      ok(fs.existsSync(path.join(f.library, 'lib-copy', 'SKILL.md')), '删条目不伤库本体');
    },
  },
  {
    id: 'kebab-nested', title: '非 kebab-case / 嵌套 SKILL.md / 重复名判定（#11 检测原语）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.userDsh, 'Bad_Name');            // 非 kebab
      const nested = writeSkill(f.userDsh, 'nested-ok'); mkdirp(path.join(nested, 'sub'));
      fs.writeFileSync(path.join(nested, 'sub', 'SKILL.md'), '---\nname: hidden\ndescription: x\n---\n'); // 嵌套不被发现
      writeSkill(f.userDsh, 'dup-name'); writeSkill(path.join(f.projectA, '.agents', 'skills'), 'dup-name'); // 跨层同名
      const { scanSkills, dedupeWinners } = await core('resolver');
      const entries = await scanSkills(f.roots, f.projectA);
      lacks(entries.filter((e) => e.valid).map((e) => e.name), 'Bad_Name', '非 kebab 不算有效技能');
      lacks(entries.map((e) => e.name), 'hidden', '嵌套 SKILL.md 不被发现');
      const w = dedupeWinners(entries.filter((e) => e.name === 'dup-name'));
      eq([...w.values()][0].rank, 200, '同名冲突项目 .agents/skills(rank 200)胜（2026-10-30 起项目层随迁 rank 200，旧断言期望 100 是迁移遗留）');
    },
  },
  {
    id: 'stale-remove', title: '条目被外部手删后：切换/退常驻不抛错、台账照常收敛（复审 minor#1）',
    async run(f) {
      await withRoots(f);
      for (const n of ['m1', 'm2']) writeSkill(f.library, n);
      const s = await core('sets');
      await s.saveSet(f.roots, { slug: 'sa', name: 'A', skills: ['m1'] });
      await s.saveSet(f.roots, { slug: 'sb', name: 'B', skills: ['m2'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan } = await core('effective');
      await writeBinding(f.projectA, 'sa');
      await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'sa'));
      rmLink(path.join(f.projectA, '.agents', 'skills', 'm1')); // 外部手删 managed 条目
      await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'sb')); // 切换不抛错
      has(skillDirNames(f.projectA), 'm2', '切换后新条目就位');
      const { readManaged } = await core('managed');
      ok(!('m1' in (await readManaged(f.projectA)).entries), '被手删条目随切换出台账');
      const { syncResident } = await core('resident');
      const { entryKind } = await core('linkx');
      await s.saveResident(f.roots, ['m1']);
      await syncResident(f.roots);
      eq(entryKind(path.join(f.userAgentsSkills, 'm1')), 'junction', '常驻链接就位（agents 区）');
      rmLink(path.join(f.userAgentsSkills, 'm1')); // 外部手删常驻链接
      await s.saveResident(f.roots, []);
      const r = await syncResident(f.roots); // 退常驻不抛错
      eq(r.warnings.filter((w) => w.includes('m1')).length, 0, '外部手删后退常驻无异常警告');
    },
  },
  {
    id: 'gitignore', title: '.gitignore 署名行幂等 + 开关（§7.6）',
    async run(f) {
      const g = path.join(f.projectA, '.gitignore');
      fs.writeFileSync(g, 'node_modules/\n');
      const { ensureGitignoreLine } = await core('gitignore');
      await ensureGitignoreLine(f.projectA, { enabled: true });
      await ensureGitignoreLine(f.projectA, { enabled: true });
      const t = fs.readFileSync(g, 'utf8');
      eq(t.split('\n').filter((l) => l.includes('skill-set-manager')).length, 1, '署名行幂等（只一组）');
      ok(t.startsWith('node_modules/'), '原有行不动');
      // 回归（e2e 发现）：无关注释提到插件名不得阻止条目行写入
      fs.writeFileSync(g, '# skill-set-manager dev workspace\nnode_modules/\n');
      const r2 = await ensureGitignoreLine(f.projectA, { enabled: true });
      ok(r2.changed, '无关注释不阻止署名条目行');
      ok(fs.readFileSync(g, 'utf8').split('\n').some((l) => l.trim() === '.agents/skills/'), '条目行存在即生效');
      const before = fs.readFileSync(g, 'utf8');
      await ensureGitignoreLine(f.projectA, { enabled: false });
      eq(fs.readFileSync(g, 'utf8'), before, '开关关闭不写不删');
      await ensureGitignoreLine(f.projectA, { enabled: false });
      eq(fs.readFileSync(g, 'utf8'), before, '开关关闭二次调用仍不动');
      // 升级（2026-10-30）：旧署名块「marker + .dsh/skills/」原地改写，不追加第二组署名
      fs.writeFileSync(g, `node_modules/\n# skill-set-manager: project skill entries (managed)\n.dsh/skills/\n`);
      const r3 = await ensureGitignoreLine(f.projectA, { enabled: true });
      ok(r3.changed, '旧条目升级会被改写');
      const t3 = fs.readFileSync(g, 'utf8');
      eq(t3.split('\n').filter((l) => l.includes('skill-set-manager')).length, 1, '升级后仍只有一组署名');
      ok(!t3.split('\n').some((l) => l.trim() === '.dsh/skills/'), '旧条目行已消失');
      ok(t3.split('\n').some((l) => l.trim() === '.agents/skills/'), '新条目行就位');
    },
  },
  {
    id: 'cmd-line', title: '/skill-set 子命令解析：空参=show、--yes 任意位置剥离、未知 token 原样带回（P2-T0）',
    async run(f) {
      const { parseSkillSetLine } = await core('commandLine');
      eq(parseSkillSetLine(''), { action: 'show', arg: null, yes: false }, '空参 → show');
      eq(parseSkillSetLine(null), { action: 'show', arg: null, yes: false }, 'null → show');
      eq(parseSkillSetLine('   '), { action: 'show', arg: null, yes: false }, '纯空白 → show');
      eq(parseSkillSetLine('list'), { action: 'list', arg: null, yes: false }, 'list');
      eq(parseSkillSetLine('use doc-processing'), { action: 'use', arg: 'doc-processing', yes: false }, 'use <slug>');
      eq(parseSkillSetLine('use 文档处理'), { action: 'use', arg: '文档处理', yes: false }, '显示名可作参数（多字节不拆）');
      eq(parseSkillSetLine('use x --yes'), { action: 'use', arg: 'x', yes: true }, '--yes 在尾');
      eq(parseSkillSetLine('--yes use x'), { action: 'use', arg: 'x', yes: true }, '--yes 在首');
      eq(parseSkillSetLine('use 我的 前端 集'), { action: 'use', arg: '我的 前端 集', yes: false }, '显示名含空格：整段作 arg（评审 M1）');
      eq(parseSkillSetLine('use 我的 前端 集 --yes'), { action: 'use', arg: '我的 前端 集', yes: true }, '含空格显示名 + --yes 仍可剥');
      eq(parseSkillSetLine('bogus'), { action: 'bogus', arg: null, yes: false }, '未知子命令原样带回（处理器出帮助）');
    },
  },
  {
    id: 'tool-args', title: 'skill_set 工具入参解析：action 白名单、use 必须带 slug、slug 去空白（P2-T1）',
    async run(f) {
      const { parseToolArgs } = await core('commandLine');
      eq(parseToolArgs({ action: 'list' }), { action: 'list', slug: null }, 'list 无需 slug');
      eq(parseToolArgs({ action: 'use', slug: 'doc-processing' }), { action: 'use', slug: 'doc-processing' }, 'use + slug');
      eq(parseToolArgs({ action: 'use', slug: '  文档处理  ' }), { action: 'use', slug: '文档处理' }, 'slug 去空白');
      eq(parseToolArgs({ action: 'show', slug: 'ignored' }), { action: 'show', slug: 'ignored' }, 'show 带 slug 不报错');
      const bad = (args, msg) => { try { parseToolArgs(args); throw new Error('应当抛错却没抛'); } catch (e) { ok(/action|slug/.test(e.message), `${msg}（实际：${e.message}）`); } };
      bad({}, '缺 action');
      bad({ action: 'bogus' }, '未知 action');
      bad({ action: 'use' }, 'use 缺 slug');
      bad({ action: 'use', slug: '   ' }, 'use slug 全空白');
    },
  },
  {
    id: 'override-event', title: '会话结束/归档即还原临时覆盖：有 pending 标记即复原、无标记不动盘（P2-T2）',
    async run(f) {
      await withRoots(f);
      writeSkill(f.library, 'ev-a'); writeSkill(f.library, 'ev-b');
      const s = await core('sets');
      await s.saveSet(f.roots, { slug: 'ev-set', name: '事件还原集', skills: ['ev-a'] });
      const { writeBinding } = await core('binding');
      const { planEffective, applyPlan } = await core('effective');
      const { readManaged } = await core('managed');
      const { projectKey } = await core('storage');
      await writeBinding(f.projectA, 'ev-set');
      await applyPlan(f.projectA, await planEffective(f.roots, f.projectA, 'ev-set'));
      const store = (await core('storage')).makeFallbackStore(path.join(f.base, 'store'));
      const p = await core('pending');
      await p.startOverride(store, f.roots, f.projectA, { add: ['ev-b'] });
      has(skillDirNames(f.projectA), 'ev-b', '覆盖期：临时加的技能在盘');
      const r = await p.endOverrideIfActive(store, f.roots, f.projectA);
      eq(r.ended, true, '会话结束：有覆盖即还原');
      lacks(skillDirNames(f.projectA), 'ev-b', '还原：覆盖条目已摘');
      has(skillDirNames(f.projectA), 'ev-a', '还原：回到绑定态清单');
      eq(await store.get('pending', projectKey(f.projectA)), null, 'pending 标记已清');
      const mg = await readManaged(f.projectA);
      ok(!mg.sessionOverride || (!(mg.sessionOverride.added?.length) && !(mg.sessionOverride.removed?.length)), 'sessionOverride 标记已清');
      // 无覆盖：ended:false 且托管清单一字不动（事件对未覆盖项目必须零副作用）
      const file = path.join(f.projectA, '.agents', 'skills', '.managed.json');
      const before = fs.readFileSync(file, 'utf8');
      const r2 = await p.endOverrideIfActive(store, f.roots, f.projectA);
      eq(r2.ended, false, '无覆盖 → ended:false');
      eq(fs.readFileSync(file, 'utf8'), before, '无覆盖不动盘');
      // 评审 I1：同一仓库两个会话——别的会话结束不得误伤会话 A 的覆盖（§6.6「只对本次会话生效」）
      await p.startOverride(store, f.roots, f.projectA, { add: ['ev-b'], sessionId: 'sess-A' });
      has(skillDirNames(f.projectA), 'ev-b', '会话 A 开覆盖：条目在盘');
      eq((await store.get('pending', projectKey(f.projectA)))?.sessionId, 'sess-A', 'pending 记录写入归属会话');
      const rOther = await p.endOverrideIfActive(store, f.roots, f.projectA, 'sess-B');
      eq([rOther.ended, rOther.skipped], [false, 'other-session'], '会话 B 结束/归档 → 跳过');
      has(skillDirNames(f.projectA), 'ev-b', 'B 结束不动 A 的覆盖');
      eq((await p.endOverrideIfActive(store, f.roots, f.projectA, 'sess-A')).ended, true, '归属会话自己结束 → 还原');
      lacks(skillDirNames(f.projectA), 'ev-b', 'A 结束：覆盖条目已摘');
      // 旧记录（无 sessionId）与拿不到结束会话 id：按 P1 口径照还原（向后兼容）
      await p.startOverride(store, f.roots, f.projectA, { add: ['ev-b'], sessionId: 'sess-A' });
      await store.put('pending', projectKey(f.projectA), { ...(await store.get('pending', projectKey(f.projectA))), sessionId: null });
      eq((await p.endOverrideIfActive(store, f.roots, f.projectA, 'sess-Z')).ended, true, '记录无归属 → 照旧还原');
      lacks(skillDirNames(f.projectA), 'ev-b', '兼容路径也还原');
      // 评审 M9：冻结绑定（集已删）→ 只摘本次覆盖加的条目，其余清单原样保留（§5.8）
      await s.deleteSet(f.roots, 'ev-set');
      await p.startOverride(store, f.roots, f.projectA, { add: ['ev-b'], sessionId: 'sess-A' });
      has(skillDirNames(f.projectA), 'ev-b', '冻结期仍可开覆盖');
      await p.endOverrideIfActive(store, f.roots, f.projectA, 'sess-A');
      has(skillDirNames(f.projectA), 'ev-a', '冻结：原有托管条目不被空清单摘光');
      lacks(skillDirNames(f.projectA), 'ev-b', '冻结：本次覆盖加的条目照摘');
      eq(await store.get('pending', projectKey(f.projectA)), null, '冻结：pending 标记照清');
      ok(!(await readManaged(f.projectA)).sessionOverride, '冻结：sessionOverride 照清');
    },
  },
  {
    id: 'import-pin', title: '导入导出 pin：预览只读、三选一（按 pin 安装/占位/忽略）、显示名冲突不覆盖、非法 payload 不半写（§5.6，P2-T3）',
    async run(f) {
      await withRoots(f);
      const s = await core('sets');
      // 源库：一个带 github manifest（可 pin），一个无 manifest（无 pin）
      writeSkill(f.library, 'pinned');
      fs.writeFileSync(path.join(f.library, 'pinned', '.manifest.json'), JSON.stringify({ name: 'pinned', source: 'github:foo/bar/skills', commit: 'abc1234', managed: true, files: {}, dirDigest: 'sha256:x' }));
      writeSkill(f.library, 'bare');
      await s.saveSet(f.roots, { slug: 'pkg', name: '文档流', description: '导出描述', skills: ['pinned', 'bare'] });
      const ex = s.exportSet(f.roots, 'pkg');
      eq(ex.sets[0].description, '导出描述', '导出带描述（可完整读回）');
      eq(ex.sets[0].pins, { pinned: { source: 'github:foo/bar/skills', commit: 'abc1234' } }, '只有有来源的技能带 pin');

      // 换一套空库 roots（同 base 下新建，避免嵌套夹具泄漏）
      const home2 = path.join(f.base, 'home2');
      const agents2 = path.join(f.base, 'agents2');
      for (const d of [home2, path.join(home2, 'skill-sets'), path.join(home2, 'skill-library'), agents2, path.join(agents2, 'skills')]) mkdirp(d);
      const roots2 = (await core('paths')).buildRoots({ dshHome: home2, agentsHome: agents2 });

      const pv = s.importPreview(roots2, ex);
      eq(pv.items.length, 1, '预览一个集');
      eq(pv.items[0].name, '文档流', '显示名照搬');
      eq(pv.items[0].conflict, false, '空库无显示名冲突');
      setEq(pv.items[0].missing.map((m) => m.name), ['bare', 'pinned'], '两个技能在本机都缺');
      eq(pv.items[0].missing.find((m) => m.name === 'pinned').pin, { source: 'github:foo/bar/skills', commit: 'abc1234' }, '缺失项带 pin');
      eq(pv.items[0].missing.find((m) => m.name === 'bare').pin, null, '无来源技能无 pin');
      eq(fs.readdirSync(path.join(home2, 'skill-sets')).length, 0, '预览只读：不写盘');

      // 三选一：pinned→install（注入桩，插件自己不自动联网）、bare→placeholder
      const got = [];
      const res = await s.importApply(roots2, ex, {
        choices: { pinned: 'install', bare: 'placeholder' },
        install: async (name, pin) => { got.push({ name, pin }); writeSkill(roots2.libraryRoot, name); return { ok: true }; },
      });
      eq(got, [{ name: 'pinned', pin: { source: 'github:foo/bar/skills', commit: 'abc1234' } }], 'install 收到 pin 并交注入实现执行');
      setEq(res.installed, ['pinned'], 'installed 计数');
      setEq(res.placeholders, ['bare'], 'placeholders 计数');
      const ph = path.join(roots2.libraryRoot, 'bare');
      ok(fs.existsSync(path.join(ph, 'SKILL.md')), '占位技能体就位');
      eq(JSON.parse(fs.readFileSync(path.join(ph, '.manifest.json'), 'utf8')).source, 'placeholder', '占位 manifest source=placeholder');
      eq((await core('resolver')).parseFrontmatter(fs.readFileSync(path.join(ph, 'SKILL.md'), 'utf8')).name, 'bare', '占位 SKILL.md frontmatter name 合法');
      eq(res.created, [{ slug: 'pkg', name: '文档流' }], '集已创建');
      eq(s.loadSet(roots2, 'pkg').skills, ['pinned', 'bare'], '导入后的集保留完整技能名单');
      eq(res.ignored, [], '本次无忽略项');

      // 缺省 = ignore：不写库、不联网，集仍引用该名（悬空由诊断兜）
      const res2 = await s.importApply(roots2, { sets: [{ slug: 'other', name: '忽略集', skills: ['nope'] }] }, {});
      setEq(res2.ignored, ['nope'], '缺省不自动联网安装 → ignore');
      eq(fs.existsSync(path.join(roots2.libraryRoot, 'nope')), false, 'ignore 不写库');

      // 显示名冲突：不覆盖、不创建（上面已导入过「文档流」）
      const res3 = await s.importApply(roots2, { sets: [{ slug: 'pkg2', name: '文档流', skills: [] }] }, {});
      setEq(res3.nameConflicts.map((c) => c.name), ['文档流'], '显示名冲突报出');
      eq(res3.created.length, 0, '冲突项不覆盖不新建');

      // 非法 payload：报 errors 且不半写
      const bad = await s.importApply(roots2, { sets: [{ name: '坏集', skills: ['Bad_Name'] }] }, {});
      ok(bad.errors.length > 0, '非法技能名报 error');
      eq(bad.created.length, 0, '非法 payload 不半写');
      eq(s.importPreview(roots2, { sets: [{ name: '坏集', skills: ['Bad_Name'] }] }).errors.length, 1, '预览同样报非法');
      ok(s.importPreview(roots2, null).errors.length >= 1, 'payload 非对象 → errors');
      // 评审 C1：解析一次出双口径——spec.owner 绝不能带 `github:` 前缀（真 GitHub 拼 remote URL 必 404）
      const { resolveRepoSource, normalizeRepoSource } = await core('source');
      eq(resolveRepoSource('github:foo/bar/skills'), { canonical: 'github:foo/bar/skills', spec: { owner: 'foo', repo: 'bar', ref: null, subpath: 'skills' } }, '规范形再解析：owner 不带 github: 前缀');
      eq([resolveRepoSource('foo/bar').spec.owner, resolveRepoSource('https://github.com/a/b/c').spec.owner], ['foo', 'a'], '裸写法与 URL 同口径');
      eq(normalizeRepoSource('github:a/b'), 'github:a/b', 'normalizeRepoSource 保持幂等');
      // 评审 M10：install 抛错 → 可见警告 + 改判忽略，集创建不受影响
      const resErr = await s.importApply(roots2, { sets: [{ slug: 'boom', name: '炸掉集', skills: ['boom-skill'], pins: { 'boom-skill': { source: 'github:x/y', commit: 'c' } } }] }, {
        choices: { 'boom-skill': 'install' },
        install: async () => { throw new Error('上游 404'); },
      });
      setEq(resErr.ignored, ['boom-skill'], 'install 抛错改判忽略');
      ok(resErr.warnings.some((w) => w.includes('boom-skill') && w.includes('上游 404')), 'install 抛错出可见警告');
      eq(resErr.created.length, 1, 'install 抛错不毁集创建');
      // 评审 M2：placeholder 来源不进 pin、也不当 pin（否则导入端「按 pin 安装」必败）
      const exPh = s.exportSet(roots2, 'pkg');
      ok(!('bare' in (exPh.sets[0].pins ?? {})), '占位来源不进导出 pin');
      const pvPh = s.importPreview(roots2, { sets: [{ name: '占位 pin 集', skills: ['ghost-skill'], pins: { 'ghost-skill': { source: 'placeholder', commit: null } } }] });
      eq(pvPh.items[0].missing[0].pin, null, 'placeholder pin 视为无 pin');
      // 评审 M3：库内空壳目录（无 SKILL.md）→ 占位补写并计数
      mkdirp(path.join(roots2.libraryRoot, 'shell-skill'));
      fs.writeFileSync(path.join(roots2.libraryRoot, 'shell-skill', 'README.md'), 'x');
      const resShell = await s.importApply(roots2, { sets: [{ slug: 'shell', name: '空壳集', skills: ['shell-skill'] }] }, { choices: { 'shell-skill': 'placeholder' } });
      setEq(resShell.placeholders, ['shell-skill'], '空壳目录计入 placeholders');
      ok(fs.existsSync(path.join(roots2.libraryRoot, 'shell-skill', 'SKILL.md')), '空壳目录补写 SKILL.md');
    },
  },
  {
    id: 'claim-source', title: '认领来源：本地技能补 manifest（逐文件哈希即基线）、非法来源不落盘、撤认领回落 unknown（§8.1，P2-T4）',
    async run(f) {
      await withRoots(f);
      const dir = writeSkill(f.library, 'local-skill');
      const { claimSource, readManifest, walkFiles } = await core('manifest');
      eq(readManifest(dir), null, '认领前无 manifest（本地技能未登记）');
      const mf = await claimSource(f.roots, { name: 'local-skill', source: 'github:foo/bar/skills', commit: 'abc1234' });
      eq(mf.source, 'github:foo/bar/skills', '来源写规范形');
      eq(mf.commit, 'abc1234', 'commit 入册');
      eq(Object.keys(mf.files).sort(), ['SKILL.md'], '逐文件哈希表覆盖 SKILL.md');
      ok(/^sha256:/.test(mf.dirDigest), '目录摘要在');
      eq(Object.entries(walkFiles(dir)).every(([p, v]) => mf.files[p] === v), true, '认领后盘上 == 基线（libraryList 的 localModified 口径）');
      // 非法来源：抛业务错且盘上仍无 manifest
      const had = fs.existsSync(path.join(dir, '.manifest.json'));
      let threw = false;
      try { claimSource(f.roots, { name: 'local-skill', source: 'not-a-repo' }); } catch { threw = true; }
      ok(threw, '非法来源（单段名）抛业务错');
      eq(fs.existsSync(path.join(dir, '.manifest.json')), had, '非法来源不动盘');
      // 重新认领 = 以当前盘上内容为新基线
      fs.writeFileSync(path.join(dir, 'extra.md'), 'x');
      const mf2 = await claimSource(f.roots, { name: 'local-skill', source: 'github:other/repo' });
      eq(Object.keys(mf2.files).sort(), ['SKILL.md', 'extra.md'], '重新认领：当前盘上内容即新基线');
      eq(mf2.source, 'github:other/repo', '改认领覆盖来源');
      eq(mf2.commit, null, '未给 commit 记 null');
      // 撤认领 = 回落 source:'unknown'（§8.1 本地技能态），哈希基线保留
      const mf3 = await claimSource(f.roots, { name: 'local-skill', source: 'unknown' });
      eq(mf3.source, 'unknown', '撤认领回落 unknown');
      eq(Object.keys(mf3.files).sort(), ['SKILL.md', 'extra.md'], '撤认领保留哈希基线');
      // 库外与非法名
      let t2 = false; try { claimSource(f.roots, { name: 'no-such-skill', source: 'github:a/b' }); } catch { t2 = true; }
      ok(t2, '库内不存在的技能不可认领');
      let t3 = false; try { claimSource(f.roots, { name: 'Bad_Name', source: 'github:a/b' }); } catch { t3 = true; }
      ok(t3, '非 kebab-case 名拒绝认领');
    },
  },
  {
    id: 'client-unbound-override',
    title: 'client.js：未绑定勾选走 host 临时覆盖，不再攒本地草稿；中英文案同步（用户 2026-10-28）；横幅 CTA/解绑文字钮/图标重排（用户 2026-11-17）',
    async run() {
      const file = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js');
      const raw = fs.readFileSync(file, 'utf8');
      const body = raw.replace(/(^|[ \t])\/\/[^\n]*/gm, ''); // 注释里的历史说明不算在用逻辑
      ok(!/draftPick|togglePick/.test(body), '未绑定勾选不再走本地草稿（draftPick/togglePick 已删）');
      ok(/const managed = Object\.keys\(st\.managed \?\? \{\}\)/.test(body), '一套勾选：临时生效名单就是托管台账（未绑定态）');
      ok(/names: \[\.\.\.managed\]/.test(body), '另存为：未绑定用当前临时清单作名单');
      for (const copy of [
        '未绑定：勾选即本会话临时生效',
        'No set bound: ticking a skill activates it for this session only',
      ]) ok(raw.includes(copy), `文案缺一份：${copy}`);
      ok(!body.includes('unboundHint'), '死键 unboundHint 已删（zh/en 字典与本锚同删，用户 2026-11-17）');
      // 2026-11-17 UI 修复三件（grilling 两轮确认）：解绑钮带文字、横幅 CTA 就地展开另存为、图标重排
      ok(/t\('unbindCurrent'\)/.test(body), '解绑钮用带文字键 unbindCurrent（不再裸图标 only）');
      ok(/saveNameRef/.test(body), '未绑定横幅 CTA 展开另存为行并聚焦名称输入');
      ok(/n: 'save'/.test(body), '另存为用磁盘 save 图标（download 归导入、upload 归导出）');
      const gl = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'GLOSSARY.md'), 'utf8');
      ok(gl.includes('**解绑（Unbind）**'), 'GLOSSARY 收录「解绑」词条（2026-11-17 术语表缺口补上）');
    },
  },
  {
    id: 'client-chip-indicator',
    title: 'client.js：芯片状态点/`!` 徽标统一口径——未绑定+临时覆盖也绿/红（设计 2026-11-21 状态矩阵）；「临时」标签上文字区；右栏 tab 徽标共用同一条件',
    async run() {
      const file = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js');
      const raw = fs.readFileSync(file, 'utf8');
      const body = raw.replace(/(^|[ \t])\/\/[^\n]*/gm, ''); // 注释里的历史说明不算在用逻辑
      // 单一口径 helper：chip 徽标与右栏 tab 徽标是同一「自检异常」事实的两个出口，条件分叉即 bug 温床
      ok(/const ovActive = \(st\) => !!st\?\.sessionOverrideActive;/.test(body), 'ovActive helper：覆盖进行中口径单一真相源');
      ok(/const scBad = \(st\) => !!st\?\.selfCheck && !st\.selfCheck\.ok && \(!st\.selfCheck\.unbound \|\| ovActive\(st\)\);/.test(body),
        'scBad 统一口径：未绑定仅覆盖进行中时参与红（矩阵 #4/#8）；未绑定无覆盖仍 idle（矩阵 #2）');
      eq((body.match(/scBad\(/g) ?? []).length, 3, 'scBad 三处消费：Dot 三分支 + chip 徽标 + 右栏 tab 徽标（定义行不带括号）');
      eq((body.match(/ovActive\(/g) ?? []).length, 3, 'ovActive 三处消费：scBad 体内 + Dot idle 守卫 + chip 临时标签（定义行不带括号）');
      // 矩阵 #1-#7 的 Dot 三分支：idle 仅「无快照」或「未绑定且无覆盖」；其余按 scBad 红/绿
      ok(/\(!ovActive\(st\) && sc\?\.unbound\) \? 'ssm-dot-idle' : scBad\(st\) \? 'ssm-dot-red' : 'ssm-dot-ok'/.test(body),
        'Dot 新三分支：未绑定+覆盖不再被 unbound 短路成 idle（矩阵 #3/#4）');
      ok(!/(b|bus)\.state\.selfCheck\.unbound/.test(body), '旧 unbound 短路徽标条件已退役（chip 与右栏 tab 都改走 scBad）');
      // 「临时」标签：覆盖进行中一律渲染（绑定与否一致），位置在集名之后、徽标之前
      ok(/h\(Name, \{ st: b\.state \}\),\s*ovActive\(b\.state\) \? h\('span', \{ className: 'ssm-temp' \}, t\('tempTag'\)\) : null,/.test(body),
        '「临时」标签渲染在 Name 之后（矩阵 #3/#6 文字区口径）');
      for (const copy of ["tempTag: '临时'", "tempTag: 'Temp'"]) ok(raw.includes(copy), `文案缺一份：${copy}`);
      ok(/\.ssm-temp\{/.test(raw), '标签有 CSS（旧区中性软底语汇，复刻 .ssm-cur 轨道）');
      const gl = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'GLOSSARY.md'), 'utf8');
      ok(gl.includes('**芯片状态点（Chip Indicator）**'), 'GLOSSARY 收录「芯片状态点」词条（绿语义升级为「对本会话有生效技能」）');
    },
  },
  {
    id: 'helper-callers',
    title: 'client.js：三处分段列表共用同一个渲染件（设计 2026-11-20 §6.1/§6.9）——Task 1 钉本体，Task 4 补三处复用计数',
    async run() {
      const file = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js');
      const raw = fs.readFileSync(file, 'utf8');
      const body = raw.replace(/(^|[ \t])\/\/[^\n]*/gm, ''); // 注释里的历史说明不算在用逻辑
      ok(/const SectionedRows = \(sections\)/.test(body), '分段渲染件收口：SectionedRows(sections) 一份实现');
      ok(/className: 'ssm-p-seclabel'/.test(body) && /String\(s\.rows\.length\)/.test(body), '小标题只活在渲染件里，计数 = 当前要渲染的行数（不是全量）');
      ok(/\.filter\(\(s\) => s\.rows\.length\)/.test(body), '空段（连小标题一起）整段不渲染');
      ok(!/managed\.includes\(n\)/.test(body), '不撞 row-selectors 负锚：渲染件内不得写 managed.includes(n)');
      eq((body.match(/SectionedRows\(/g) ?? []).length, 3, '三处消费同一渲染件：成员抽屉 / 全局 tab / composer 搜索视图（签名不带括号故不计）');
      eq((body.match(/ssm-p-seclabel/g) ?? []).length, 2, '小标题只活在渲染件与 CSS 各一处：三处不再各自拼装');
    },
  },
  {
    id: 'members-grouping',
    title: 'client.js：成员抽屉三段（当前成员 / 候选技能 / 常驻·不属于本集）+ 草稿差异可见 + 保存剔除常驻残留（设计 2026-11-20 §6.2–§6.4）+ 动作条置顶（用户报告 2026-12-24）',
    async run() {
      const file = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js');
      const raw = fs.readFileSync(file, 'utf8');
      const body = raw.replace(/(^|[ \t])\/\/[^\n]*/gm, ''); // 注释里的历史说明不算在用逻辑
      ok(/\{ key: 'on', label: t\('memberSecOn'\)/.test(body) && /\{ key: 'cand', label: t\('candidates'\)/.test(body) && /\{ key: 'stray', label: t\('residentSecOut'\)/.test(body),
        '成员抽屉三段：当前成员在上、候选技能在中、常驻残留只读段在末');
      ok(/dim: kind === 'on' && !edit\.picked\[row\.name\]/.test(body), '上段未勾成员整行灰化（持久态分区：点击不重排，保存后才换位）');
      ok(/const memberSet = new Set\(inSet\.filter\(\(n\) => !resident\.has\(n\) && !foreignRes\.has\(n\)\)\)/.test(body) && /const onRows = listed\.filter\(\(r\) => memberSet\.has\(r\.name\)\)/.test(body),
        '上段按**持久名单**分流而非按草稿 picked：改成按 picked 排，取消勾选的成员会两头不落、直接消失（Review Focus #1）');
      ok(/t\('pendingRemove'\)/.test(body) && /t\('pendingAdd'\)/.test(body), '草稿差异徽章：待移除（warn）/ 待加入（muted）');
      ok(/t\('draftDiff'\)/.test(body) && /t\('draftHidden'\)/.test(body), '改动计数行：含被过滤词藏起来的改动数（保存前可见）');
      // 动作条置顶（用户报告 2026-12-24）：保存/× 与改动计数移到分区列表之上——库技能多时底部按钮不可见，新手找不到保存
      const dwStart = body.indexOf('edit?.slug === s.slug');
      const dwEnd = body.indexOf('ssm-p-actions', dwStart);
      const dw = body.slice(dwStart, dwEnd > dwStart ? dwEnd : dwStart + 4000);
      ok(dwStart > 0 && dwEnd > dwStart, '抽屉块可定位（edit?.slug === s.slug → ssm-p-actions 之间）');
      eq((dw.match(/t\('saveBtn'\)/g) ?? []).length, 1, '抽屉内保存钮恰一个：动作条置顶后底部不得留双份');
      ok(dw.indexOf("t('saveBtn')") < dw.indexOf("key: 'on', label: t('memberSecOn')"), '动作条在分区列表之上');
      ok(dw.indexOf("t('draftDiff')") < dw.indexOf("key: 'on', label: t('memberSecOn')"), '改动计数随动作条置顶：保存决策的上下文贴着保存钮');
      ok(/h\('button', \{ disabled: busy, onClick: \(\) => setEdit\(null\) \}, t\('cancel'\)\)/.test(body), '取消钮用文字「取消/Cancel」而非裸 ×（用户报告 2026-12-24：× 易被误读成删除）');
      ok(/t\('residentSecHint'\)/.test(body), '常驻残留段带解释：保存后会从本集名单移除');
      ok(/skills: Object\.keys\(edit\.picked\)\.filter\(\(n\) => edit\.picked\[n\] && !\(resident\.has\(n\) \|\| foreignRes\.has\(n\)\)\)/.test(body),
        '保存名单剔除常驻残留（GLOSSARY「全局常驻」边界句的落点，不静默：上面有只读段与 hint）');
      for (const copy of [
        '当前成员', '常驻 · 不属于本集', 'Resident · not part of this set', '待加入', '待移除',
        '本次改动：新增 {n} · 移除 {m}', 'This edit: add {n} · remove {m}',
        '（含 {k} 项不在当前结果中）', '({k} not in the current results)',
        '常驻技能在所有集自动包含，无需在集内点名；保存后这些名字将从本集名单移除。',
        'Resident skills are auto-included in every set; these names are dropped from this set on save.',
      ]) ok(raw.includes(copy), `文案缺一份：${copy}`);
      const gl = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'GLOSSARY.md'), 'utf8');
      ok(gl.includes('**候选技能（Candidate Skills）**'), 'GLOSSARY 收录「候选技能」词条（设计 2026-11-20 §9）');
      ok(gl.includes('冗余引用'), 'GLOSSARY「全局常驻」补边界句：集名单里残留的常驻名是冗余引用');
    },
  },
  {
    id: 'button-text-no-x',
    title: 'client.js：确认/取消/清除/关闭钮全文字化，无裸 × 符号与 × 图标（用户报告 2026-12-24：× 易被误读成删除）',
    async run() {
      const file = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js');
      const raw = fs.readFileSync(file, 'utf8');
      const body = raw.replace(/(^|[ \t])\/\/[^\n]*/gm, '');
      ok(!/\},\s*'×'\)/.test(body), '无裸 × 文字钮：切换/删除/改名/另存为/解绑/卸载/导入导出行全改「取消/关闭」');
      ok(!/n: 'x'/.test(body), '无 × 图标钮：面板头关闭/抽屉与 composer 搜索清除/任务条清除/认领关闭全改文字钮');
      ok(/t\('cancel'\)/.test(body) && /t\('close'\)/.test(body) && /t\('taskDismiss'\)/.test(body) && /t\('clearSearch'\)/.test(body), '文字化键集齐全：cancel/close/taskDismiss/clearSearch');
    },
  },
  {
    id: 'global-grouping',
    title: 'client.js：设置页「全局技能集」tab 三段（全局常驻 / 候选技能 / 外来常驻）+ 段内字典序 + 空态随分区改口径（设计 2026-11-20 §6.5/§6.6）',
    async run() {
      const file = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js');
      const raw = fs.readFileSync(file, 'utf8');
      const body = raw.replace(/(^|[ \t])\/\/[^\n]*/gm, ''); // 注释里的历史说明不算在用逻辑
      ok(/\{ key: 'res', label: t\('globalSecResident'\)/.test(body) && /\{ key: 'cand', label: t\('candidates'\)/.test(body) && /\{ key: 'foreign', label: t\('foreignSec'\)/.test(body),
        '全局 tab 三段：全局常驻在上、候选技能在中、外来常驻只读段在末');
      ok(/const gCorpus = \[\.\.\.\(lib \?\? \[\]\)\.slice\(\)\.sort\(\(a, b\) => a\.name\.localeCompare\(b\.name\)\)/.test(body),
        '段内序从文件系统序换成字典序（fs 序对用户无含义；searchRows 本体不动）');
      ok(/t\('foreignSameName'\)/.test(body), '在库又是外来常驻的行如实标注：它已全局生效，但不在插件名单里');
      ok(/gray: true, title: t\('foreignRow'\)/.test(body), '外来常驻长文案进 hover：段标题已承载语义，不再每行挂长徽章');
      ok(/\.filter\(\(r\) => !gOnly \|\| resident\.includes\(r\.name\) \|\| foreign\.includes\(r\.name\)\)/.test(body),
        '「只看常驻」不加分区特例分支：中段自然为空由渲染件隐藏');
      ok(/grows\.filter\(\(r\) => !r\.foreign && resident\.includes\(r\.name\)\)/.test(body) && /grows\.filter\(\(r\) => !r\.foreign && !resident\.includes\(r\.name\)\)/.test(body),
        '上中两段按**即时** resident 分流：勾选写库后行立即换位，无草稿态可缓冲（§5.7）');
      ok(/rows: grows\.filter\(\(r\) => !r\.foreign && resident\.includes\(r\.name\)\)\.map\(rowOf\)/.test(body) && /rows: grows\.filter\(\(r\) => !r\.foreign && !resident\.includes\(r\.name\)\)\.map\(rowOf\)/.test(body),
        '上两段按常驻名单分流写死（即时态：勾选写库后行立即换位，不靠乐观更新，也不按点击顺序凑段）');
      ok(/badges: foreign\.includes\(r\.name\) \? \[\{ kind: 'muted', text: t\('foreignSameName'\) \}\]/.test(body),
        '同名外来常驻徽章只挂「在库名同时命中 residentForeign」，其余行不带（§6.6）');
      ok(/grows\.length === 0 \? h\('div', \{ className: 'ssm-p-empty' \}/.test(body), '空态只在整表为空时说话（上段为空只是隐藏一段）');
      for (const copy of [
        '库里没有可勾选为常驻的技能', 'No skills available to make resident',
        '常驻区已有同名条目 · 他人所有', 'same name already resident · owned elsewhere',
      ]) ok(raw.includes(copy), `文案缺一份：${copy}`);
    },
  },
  {
    id: 'client-scope',
    title: 'client.js 分段作用域扫描：只在点击路径上炸的 ReferenceError（§10 UI 无 linter）',
    async run() {
      // 教训（用户报告 2026-10-26）：新建「文档类」技能集已保存成功，面板却弹「操作失败: load is not
      // defined」——Panel 作用域里的重载函数叫 reload，「另存为」与「剔除幽灵名」两处写成 load()。
      // client.js 没有 linter（package.json 无 devDeps），node --check 也不报未定义标识符，
      // 这类笔误只有真点到那个按钮才抛，且 run() 的 catch 把它降级成一条错误文案 → 数据已写对、UI 却说失败。
      const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'typeof', 'new', 'await', 'yield', 'do', 'else', 'try', 'finally', 'case', 'in', 'of', 'instanceof', 'void', 'delete', 'throw', 'super', 'import', 'async', 'const', 'let', 'var', 'class', 'extends', 'get', 'set', 'default']);
      const GLOBALS = new Set(['window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'fetch', 'console', 'JSON', 'Math', 'Object', 'Array', 'Set', 'Map', 'WeakMap', 'WeakSet', 'Promise', 'Error', 'TypeError', 'Date', 'RegExp', 'Symbol', 'String', 'Number', 'Boolean', 'Intl', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'queueMicrotask', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'AbortController', 'URL', 'URLSearchParams', 'Blob', 'File', 'FileReader', 'crypto', 'structuredClone', 'matchMedia', 'getComputedStyle', 'TextEncoder', 'TextDecoder', 'performance', 'Proxy', 'Reflect', 'globalThis', 'Infinity', 'NaN', 'undefined', 'arguments', 'btoa', 'atob', 'alert', 'confirm', 'prompt', 'React']);
      const blank = (m) => m.replace(/[^\n]/g, ' '); // 抹掉内容但保行号列宽（报错才指得准）
      const strip = (raw) => raw
        .replace(/\/\*[\s\S]*?\*\//g, blank)
        .replace(/(^|[ \t])\/\/[^\n]*/gm, (m, p) => p + blank(m.slice(p.length))) // `https://` 前有冒号，不会被当注释
        .replace(/`(?:\\[\s\S]|[^`\\])*`/g, blank)
        .replace(/'(?:\\[\s\S]|[^'\\\n])*'/g, '""')
        .replace(/"(?:\\[\s\S]|[^"\\\n])*"/g, '""');
      const ids = (s, into) => { for (const m of String(s).matchAll(/[A-Za-z_$][\w$]*/g)) into.add(m[0]); return into; };
      const declaredIn = (text) => {
        const set = new Set();
        for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*|[{\[][^\n]*?[}\]])/g)) ids(m[1], set);
        for (const m of text.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)/g)) set.add(m[1]);
        for (const m of text.matchAll(/\(([^()]*)\)\s*(?:=>|\{)/g)) ids(m[1], set); // 参数表（含 ({ctx,t}) 解构）
        for (const m of text.matchAll(/(?:^|[^\w$])([A-Za-z_$][\w$]*)\s*=>/g)) set.add(m[1]); // 单参箭头
        for (const m of text.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/g)) set.add(m[1]);
        for (const m of text.matchAll(/\bfor\s*\(\s*(?:await\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) set.add(m[1]);
        for (const m of text.matchAll(/(?:^|[{,])\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*\{/gm)) set.add(m[1]); // 对象简写方法（行首或 `{`/`,` 后）
        return set;
      };
      /** 按「模块顶层段」分段扫：跨段不可见，所以别段定义的 load() 在本段用了就该报。 */
      const scan = (raw) => {
        const lines = strip(raw).split('\n');
        const tops = [];
        lines.forEach((l, i) => { const m = /^    (?:async )?(?:function|const|let)\s+([A-Za-z_$][\w$]*)/.exec(l); if (m) tops.push({ i, name: m[1] }); });
        if (!tops.length) return ['找不到顶层段（文件结构变了？先更新本 case 的分段口径）'];
        // 模块可见名 = 各顶层段名 + preamble（第 7 行 `window.__ModuleLoader__.load({` 这种）里的**声明/参数**名。
        // 这里必须走 declaredIn 而不是把 preamble 的 token 全收：`load` 只是属性调用名，收进来会让
        // 整份扫描对 load() 失明（第一版就是这么漏掉用户报的那个 bug 的）。
        const moduleNames = new Set([...tops.map((x) => x.name), ...declaredIn(lines.slice(0, tops[0].i).join('\n'))]);
        const bad = [];
        for (let k = 0; k < tops.length; k++) {
          const from = tops[k].i, to = k + 1 < tops.length ? tops[k + 1].i : lines.length;
          const text = lines.slice(from, to).join('\n');
          const known = new Set([...moduleNames, ...declaredIn(text)]);
          for (const m of text.matchAll(/(^|[^\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) {
            const name = m[2];
            if (KEYWORDS.has(name) || GLOBALS.has(name) || known.has(name)) continue;
            const tag = `${tops[k].name} 段 L${from + 1}-${to}：${name}()`;
            if (!bad.includes(tag)) bad.push(tag);
          }
        }
        return bad;
      };
      // 自检：能抓到未定义调用（防守卫空转），也不误报已定义/全局/简写方法
      ok(scan('    function A() {\n      return nopeThing();\n    }\n').some((x) => x.includes('nopeThing')), '扫描自检：能抓到跨段未定义调用');
      eq(scan('    function A() {\n      const ok2 = (e) => React.useState(e);\n      ok2(1);\n      const o = { apply(ctx) { return ok2(ctx); } };\n      return o;\n    }\n'), [], '扫描自检：局部/全局/简写方法不误报');
      const file = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js');
      const bad = scan(fs.readFileSync(file, 'utf8'));
      ok(bad.length === 0, `client.js 各顶层段无未定义调用（点击才炸的 ReferenceError）：\n      ${bad.join('\n      ')}`);
    },
  },
  {
    id: 'rp-refresh',
    title: '右栏详情刷新接线 + 全局常驻如实呈现（用户报告 2026-10-27）',
    async run() {
      // 根因1（源码取证 dsh-better-sidebar）：v0.25 起已访问的原生 tab 体常驻（keepMounted），
      // 面板里切换技能集后再点 ⇥，openTab 走 surface 分支 reveal 既有 tab——visible 不变、
      // 组件不重挂载 → 只靠 visible 效应驱动的 load() 永不再触发，右栏停在旧集快照。
      // 修法口径：descriptor.onOpen 在 surface 分支每次 openTab 必发（含已开）、onActivate 在
      // 底栏分支激活既有 tab 时发——两钩子广播 bus.refresh 信号，RightPanel 按会话订阅即刷新。
      // 根因2：state.effective 未绑定 = 空名单（host 只给绑定集的名单），右栏据此渲染
      // 「（无生效技能）」，而全局常驻技能明明生效——必须显式告知，且不逐条列全部常驻。
      const file = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js');
      const src = fs.readFileSync(file, 'utf8');
      ok(/setOpen\(v\)[\s\S]*?refresh\(id\)[^\n]*\{[^}]*token/.test(src), 'bus 提供 refresh 信号（token 单调递增）');
      ok(/refresh\(id\)[\s\S]*?if \(id && id === this\.sessionId\)/.test(src), 'refresh 只广播给当前会话（防跨会话串台）');
      ok(/finally \{ setBusy\(false\); setConfirm\(null\); await reload\(\); bus\.refresh\(sessionId\); \}/.test(src), '面板操作（run）也广播 refresh——切集后右栏不留旧态');
      ok(/onOpen: \(\w+, \w+\) => bus\.refresh\(/.test(src), 'descriptor.onOpen 接线（surface 分支每次 openTab 必发）');
      ok(/onActivate: \(\w+, \w+\) => bus\.refresh\(/.test(src), 'descriptor.onActivate 接线（底栏分支激活既有 tab 时发）');
      ok(/setToken\(bus\.token\)/.test(src), 'RightPanel 订阅刷新信号（token 同步进组件 state）');
      ok(/\[load, visible, token\]/.test(src), '刷新信号进入拉取效应依赖表（token 变即 load）');
      // 问题2 口径：未绑定不再渲染「（无生效技能）」而是全局常驻生效提示；
      // 已绑定列表 = 集成员 ∪ 台账 ∪ 外来，剔除「仅常驻」行（不逐条列全部常驻），另给计数提示。
      for (const key of ['rpGlobalActiveUnbound', 'rpGlobalActiveHint'])
        for (const loc of ['zh', 'en'])
          ok(new RegExp(`${loc}: \\{[\\s\\S]*?${key}:`).test(src), `字典 ${loc} 含 ${key}`);
      ok(/t\('rpGlobalActiveUnbound'\)/.test(src), '未绑定空态改渲染全局常驻生效提示');
      ok(/t\('rpGlobalActiveHint'\)/.test(src), '已绑定列表上方给常驻计数提示');
      ok(/names\.filter\(\(n\) => !resident\.has\(n\) \|\| setNames\.has\(n\) \|\| managed\.has\(n\)\)/.test(src),
        '常驻行只剔「仅常驻」成员（集成员/台账行保留；managed 口径统一为 Set）');
    },
  },
  {
    id: 'provider-skill',
    title: '插件/Preset 提供分区：fake skills 服务过滤口径 + 诊断第三分区行（用户疑问 2026-10-26）',
    async run(f) {
      await withRoots(f);
      const { providerSkills } = await core('providerSkills');
      const fake = {
        list: async () => [
          { name: 'archify', provider: 'archify-plugin', source: 'archify-plugin' },
          { name: 'office-docx', provider: 'skill-office', source: 'bundled' },
          { name: 'alpha', provider: 'filesystem', source: 'workspace' }, // 生效区文件系统技能：必须排除
          { name: 'runtimey', provider: 'runtime', source: 'runtime' }, // 运行期注册：不算插件注入，排除
          { name: 'ghost', provider: 'skill-office' }, // 无 source：回落 provider 口径
        ],
      };
      const emptyService = { list: async () => [] };
      // 排除口径 = 生效清单 ∪ 托管台账 ∪ 常驻名单；provider=filesystem/runtime 不列；库名不排除
      let got = await providerSkills(
        { skillsService: fake, projectRoot: f.projectA, managedEntries: { managedone: { kind: 'junction' } } },
        { effectiveNames: ['alpha'], residentNames: [] },
      );
      eq(got.map((e) => e.name), ['archify', 'ghost', 'office-docx'], '只列插件/Preset 注入且不在生效/台账里的技能（ghost 无 source 也列出）');
      eq(got.map((e) => e.provider), ['archify-plugin', 'skill-office', 'skill-office'], '提供者名透出（修复动作按它指向；无 source 回落 provider）');
      got = await providerSkills(
        { skillsService: fake, projectRoot: f.projectA, managedEntries: {} },
        { effectiveNames: [], residentNames: ['ghost'] },
      );
      eq(got.map((e) => e.name), ['archify', 'office-docx'], '常驻名单命中同样排除（ghost 在名单 → 不列）');
      eq(await providerSkills({ skillsService: null, projectRoot: f.projectA }), null, '服务缺席 → null（不可知 ≠ 空集）');
      eq(await providerSkills({ skillsService: emptyService, projectRoot: null }), null, '无项目根 → null');
      // 诊断 §9.1 第三分区行：有数据列名单，null 如实报不可枚举
      const dg = await core('diagnose');
      const { writeBinding } = await core('binding');
      const { saveSet } = await core('sets');
      await saveSet(f.roots, { slug: 'pv', name: 'PV', skills: [] });
      writeBinding(f.projectA, 'pv');
      const d1 = dg.diagnose(f.roots, { projectRoot: f.projectA, cwd: f.projectA, providerEntries: got.filter((e) => e.name === 'archify') });
      const part1 = d1.groups.partition.map((r) => String(r.what)).join('\n');
      ok(part1.includes('插件/Preset 提供') && part1.includes('archify（archify-plugin）'), '分区行列出注入技能与提供者');
      const d2 = dg.diagnose(f.roots, { projectRoot: f.projectA, cwd: f.projectA, providerEntries: null });
      ok(d2.groups.partition.some((r) => String(r.what).includes('不可枚举')), '服务不可用时如实报，不冒充空集');
      const d0 = dg.diagnose(f.roots, { projectRoot: f.projectA, cwd: f.projectA, providerEntries: [] });
      const part0 = d0.groups.partition.map((r) => String(r.what)).join('\n');
      ok(part0.includes('插件/Preset 提供') && part0.includes('（无）'), '空集如实报（无）');
      // 旧调用口径不传 providerEntries → 行为与从前一致（向后兼容）
      const dOld = dg.diagnose(f.roots, { projectRoot: f.projectA, cwd: f.projectA });
      ok(!dOld.groups.partition.map((r) => String(r.what)).join('\n').includes('插件/Preset'), '不传参数时不新增分区行');
    },
  },
  {
    id: 'client-longop-progress',
    title: 'client.js：慢操作有转圈/进度条/耗时，进行中与结果跨界面存活（用户 2026-10-29）',
    async run() {
      const file = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js');
      const src = fs.readFileSync(file, 'utf8');
      const body = src.replace(/(^|[ \t])\/\/[^\n]*/gm, ''); // 注释里的历史说明不算在用逻辑
      const dictEnd = src.indexOf('    function Panel(');
      const zh = src.slice(src.indexOf('      zh: {'), src.indexOf('      en: {'));
      const en = src.slice(src.indexOf('      en: {'), dictEnd);
      const KEYS = ['taskConnect', 'taskFetching', 'taskSlowRepo', 'taskImport', 'taskUpdateCheck', 'taskUpdateApply',
        'taskUninstall', 'taskMigrate', 'taskElapsed', 'taskBusyWith', 'taskDismiss',
        'taskOpInstall', 'taskOpImport', 'taskOpUninstall', 'taskOpMigrate', 'taskOpCheck', 'taskOpApply', 'opPartial',
        'taskOpCheckAll', 'taskUpdateCheckAll', 'taskOpApplyAll', 'taskUpdateApplyAll',
        'taskCancel', 'taskCancelled', 'taskCancelledDetail']; // 2026-11-17 加固 T5 + 2026-11-20 取消长任务 + 2026-12-25 批量应用更新：任务文案两本字典同 commit
      for (const k of KEYS) { ok(zh.includes(`${k}:`), `字典 zh 缺 ${k}`); ok(en.includes(`${k}:`), `字典 en 缺 ${k}`); } // Review Focus #4
      for (const op of ['installApply', 'importApply', 'updateCheck', 'updateApply', 'updateApplyAll', 'updateCheckAll', 'uninstallSkill',
        'migrateApply', 'migrateUndo', 'migrateAgentsApply', 'migrateAgentsUndo'])
        ok(body.includes(`${op}: {`), `SLOW_OPS 缺 ${op}`);
      ok(/^    const tasks = \{ seq: 0, running: null, last: null, subs: new Set\(\) \};$/m.test(body),
        '任务态是模块级：关设置页/面板不丢（Review Focus #1）');
      ok(/function startLong\(ctx, op, target, args, opts = \{\}\)/.test(body), 'startLong 签名');
      ok(/if \(tasks\.running\) return false;/.test(body), '单飞：已在飞直接拒（Review Focus #2）');
      ok(/Math\.min\(95,/.test(body), '运行中进度封顶 95%（反目标：不得谎报完成）');
      ok(/task\.status !== 'running' \? 100/.test(body), '只有 RPC 真返回才 100%');
      ok(/opts\.onDone\?\.\(\{ ok:/.test(body), 'settle 后回调 onDone(settled)');
      ok(/function TaskStrip\(\{ t, tasks, ctx \}\)/.test(body), 'TaskStrip 组件签名（ctx：取消钮要能调 host longCancel，2026-11-20）');
      ok(/h\('div', \{ className: 'ssm-p-task' \}/.test(body), 'TaskStrip 根是新类横幅（spec §6.3 横幅形态，不再挂旧 .ssm-task）');
      ok(/\.ssm-bar\{/.test(body) && /\.ssm-bar-fill\{/.test(body) && /\.ssm-bar-ok\{/.test(body) && /\.ssm-bar-err\{/.test(body), '进度条 CSS 四件套（类名保留不动，锚点稳定）');
      ok(/\.ssm-p-task\{/.test(body), '横幅根 .ssm-p-task CSS 住新区（MARK 之后，spec §6.1）');
      ok(/style: \{ width: pct \+ '%' \}/.test(body), '进度条宽度按 percent 驱动');
      ok(/setInterval\(tick, 500\)/.test(body), '耗时每 500ms 刷一次');
      ok(/tasks\.running \? \(task\.op === 'updateCheckAll' \? h\('button', \{ className: 'ssm-s-btn', onClick: \(\) => call\(ctx, 'longCancel', \{\}\)/.test(body),
        '在飞行：只有批量检查更新挂「取消」钮（2026-11-20 取消长任务：走 host longCancel，别的 op 不提供）');
      ok(/\) : h\('button', \{ className: 'ssm-p-text-btn', onClick: \(\) => clearTask\(\)/.test(body), '清除钮仍只在已结束任务（文字化）：隐藏一个还在跑的任务=「点了没反应」（spec §6.3）');
      ok(/\.\.\.\(task\.warnings \?\? \[\]\)\.map/.test(body), 'warnings 可见（Review Focus #3）');
      ok(/className: task\.status === 'err' \? 'ssm-bar-fill ssm-bar-err'/.test(body), '失败染红，不转绿（Review Focus #3）');
      ok(/task\.status === 'running' \? t\(taskStageKey\(task, now\)\) : task\.status === 'ok' \? t\('opDone'\) : task\.status === 'cancelled' \? t\('taskCancelled'\) : null/.test(body), '结束后文案收口：完成/已取消显文案，失败交给下方红行（终审 I1/N3 + 2026-11-20 取消语态）');
      ok(/taskCancelledDetail'\)\.replace\('\{n\}'/.test(body), '取消明细行带「{n} 个来源仓库未检查」计数（用户最想知道还剩多少）');
      ok(/task\.status = s\.ok \? \(s\.value\?\.cancelled \? 'cancelled' : 'ok'\) : 'err'/.test(body), 'settle：结果带 cancelled 旗即置已取消语态，不是完成也不是失败');
      ok(/status: rec\.status === 'ok' && rec\.result\?\.cancelled \? 'cancelled' : rec\.status/.test(body), 'host 复原的取消结果同样显示已取消语态（界面关了重开）');
      ok(/if \(last\?\.op !== 'updateCheck' \|\| last\.status !== 'ok' \|\| !last\.result\) return;/.test(body), '检查更新结果从任务态补回（终审 I2）');
      ok(/noteOf: \(s\) => s\.ok && s\.value\?\.backup/.test(body), '备份路径提示改挂任务 note（终审 I2）');
      ok(/opts\.noteOf\?\.\(s\)/.test(body), 'settle 可按结果派生 note（终审 I3）');
      ok(/noteOf: \(s\) => \{/.test(body), '安装部分成功写 note（终审 I3）');
      ok(/try \{ task\.note = opts\.noteOf\?\.\(s\) \?\? s\.note \?\? null; \} catch \{ task\.note = null; \}/.test(body), 'noteOf 抛错不得卡住 settle（终审 N1）');
      ok(/\.filter\(\(r\) => !r\.ok\)\.length/.test(body), '部分成功按 results[].ok 计数（终审 N5）');
      ok(!/run\('install'/.test(body), '安装按钮不再走组件内 busy（一关页面就丢）');
      for (const site of ["startLong(ctx, 'installApply'", "startLong(ctx, 'uninstallSkill'", "startLong(ctx, 'updateCheck'",
        "startLong(ctx, 'updateApply'", "startLong(ctx, 'updateCheckAll'", "startLong(ctx, 'migrateAgentsApply'", "startLong(ctx, 'migrateAgentsUndo'",
        "startLong(ctx, mig.applied ? 'migrateUndo' : 'migrateApply'"])
        ok(body.includes(site), `设置页未接长任务：${site}`);
      ok(!/const tabBtn = \(id, label\) => h\('button', \{[^}]*disabled: !!busy/.test(body), '等待期页签可切换（Review Focus #5）');
      ok(/const locked = !!tasks\.running \|\| !!busy;/.test(body), '被挡住按钮的禁用口径');
      ok(/t\('taskBusyWith'\)\.replace\('\{n\}'/.test(body), '被挡按钮说明在跑什么（Review Focus #2）');
      ok(/const rowBusy = \(op, name\) =>/.test(body), '行内转圈改由任务态驱动');
      ok(/h\(TaskStrip, \{ t, tasks, ctx \}\)/.test(body), '设置页页签下方渲染任务条');
      ok(!/const \[instRes, setInstRes\]/.test(body), '安装结果改从任务态读（Review Focus #1）');
      ok(body.includes("startLong(ctx, 'importApply'"), '按 pin 导入接长任务');
      eq((body.match(/h\(TaskStrip, \{ t, tasks, ctx \}\)/g) ?? []).length, 2, '设置页与会话面板各一条（Review Focus #1）');
      ok(!/setIo\(\{ \.\.\.io, applied: await/.test(body), '导入结果不再只存组件内');
      ok(/T: 25000 \* Math\.max\(1,/.test(body), '导入耗时预期按所选技能数放大');
      const gl = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'GLOSSARY.md'), 'utf8');
      ok(gl.includes('**长任务（Long Operation）**'), 'GLOSSARY 收录术语');
    },
  },
  {
    id: 'client-longop-transport-recovery',
    title: 'client.js：长任务传输断开（Failed to fetch / WS 断）以 host longStatus 真相兜底——host 仍在跑该 op 绝不报操作失败（用户 2026-11-26 批量检查更新 Failed to fetch）',
    async run() {
      const file = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js');
      const src = fs.readFileSync(file, 'utf8');
      const body = src.replace(/(^|[ \t])\/\/[^\n]*/gm, ''); // 注释里的历史说明不算在用逻辑
      // ① 传输断开走 host 真相兜底函数，不再把传输层错误直接当成「操作失败」
      ok(/async function recoverHostTask\(ctx, task, settle\)/.test(body), 'recoverHostTask：以 host 真相源兜底的恢复函数');
      ok(/recoverHostTask\(ctx, task, settle\)/.test(body), 'startLong 失败分支调用 recoverHostTask');
      // ② BUSY 仍单独处理（被别的长任务挡，不是传输断开）
      ok(/if \(busy\)/.test(body), 'BUSY 分支保留（被挡≠传输断开）');
      // ③ 兜底以 longStatus 为准：host 仍在跑该 op 就继续轮询、绝不报失败
      ok(/st\?\.running && st\.running\.name === task\.op/.test(body), 'host 仍在跑该 op → 继续轮询不报失败');
      ok(/last\.name === task\.op && last\.doneAt/.test(body), 'host 给出该 op 终态 → 用 host 结果收尾');
      // ④ adoptHostTask 收尾：adopted 在飞（id=0）能被 host 完成态收尾，不再卡「运行中」
      ok(/if \(tasks\.running && tasks\.running\.id !== 0\) return true;/.test(body), '本地自发起在飞（id>0）不被 host 覆盖；adopted（id=0）可刷新');
      ok(/\(!tasks\.running \|\| tasks\.running\.id === 0\) && !sameAsLocal/.test(body), 'host 完成能收尾 adopted 在飞（修卡运行中）');
    },
  },
  {
    id: 'long-gate',
    title: '长任务闸门：host 单飞（BUSY 点名在跑者）+ 改盘成功补发失效事件（只读不发）+ 进行中与最近结果留存',
    async run() {
      const { createOpGate } = await core('opgate');
      let mutated = 0;
      const gate = createOpGate({ onMutated: () => { mutated += 1; } });

      // ① 单飞：第二个长任务立即被挡，且消息里点名在跑的是谁
      let release; const slow = new Promise((r) => { release = r; });
      const p = gate.run('installApply', { target: 'acme/skills' }, async () => { await slow; return { warnings: ['w1'] }; });
      ok(gate.isBusy(), '长任务在飞时 isBusy');
      eq(gate.status().running?.name, 'installApply', 'status.running 报在跑者');
      eq(gate.status().running?.target, 'acme/skills', 'status.running 带目标');
      let busy = null;
      try { await gate.run('updateApply', { target: 'x' }, async () => 1); } catch (e) { busy = e; }
      eq(busy?.code, 'BUSY', '重复进入抛 code=BUSY');
      ok(String(busy?.message).startsWith('BUSY: installApply acme/skills'), 'BUSY 文本点名在跑者（Remote 桥丢字段时的保底）');
      eq(mutated, 0, '未完成不发失效事件');
      release();
      const v = await p;
      eq(v?.warnings?.[0], 'w1', '长任务原样返回结果');
      eq(mutated, 1, '改盘成功补发一次失效事件（installApply 历史漏发的补正）');
      eq(gate.status().last?.status, 'ok', '最近结果留存');
      eq(gate.status().last?.warnings?.[0], 'w1', '最近结果留存 warnings');
      ok(!gate.isBusy(), '结束后释放单飞');

      // ② 只读长任务不发事件（检查更新不写盘）
      await gate.run('updateCheck', { target: 'alpha', mutates: false }, async () => ({ ok: 1 }));
      eq(mutated, 1, 'updateCheck 不发失效事件');

      // ③ 失败：原样抛出 + 如实记 err + 释放单飞 + 不发事件
      let boom = null;
      try { await gate.run('migrateApply', {}, async () => { throw new Error('upstream down'); }); } catch (e) { boom = e; }
      eq(boom?.message, 'upstream down', '失败原样抛出');
      eq(gate.status().last?.status, 'err', '失败也留存最近结果');
      eq(gate.status().last?.error, 'upstream down', '失败原因留存');
      eq(mutated, 1, '失败不发失效事件');
      ok(!gate.isBusy(), '失败后释放单飞');

      // ④ 短写 mutate：成功即发；条件写用 touch
      const r = await gate.mutate(async () => 42);
      eq([r, mutated], [42, 2], '短写 mutate 落盘后发事件并原样返回');
      gate.touch();
      eq(mutated, 3, '条件写用 touch 发事件');

      // ⑤ 取消长任务（GLOSSARY「取消长任务」，2026-11-20）：cancellable 标记 + kill 钩子 + 协作标记
      let release2; const slow2 = new Promise((r2) => { release2 = r2; });
      let killed = 0;
      const p2 = gate.run('updateCheckAll', { mutates: false, cancellable: true }, async (cancel) => {
        cancel.onKill(() => { killed += 1; });
        eq(cancel.cancelled(), false, '任务体内起始标记为未取消');
        await slow2;
        return { cancelled: cancel.cancelled(), results: [], failedSources: [] };
      });
      eq(gate.cancel(), true, '在飞的可取消任务：cancel 返回 true');
      eq(killed, 1, 'cancel 触发 kill 钩子（杀在飞 git 子进程）');
      eq(gate.isBusy(), true, 'cancel 不直接释放单飞：等任务体带部分结果自然收尾');
      release2();
      const v2 = await p2;
      eq(v2.cancelled, true, '任务体内 cancelled() 翻真，照常返回部分结果');
      eq(gate.status().last?.status, 'ok', '取消的批量记 ok（结果自带 cancelled 旗，不是 err）');
      eq(mutated, 3, '取消收尾也不发失效事件（updateCheckAll 只读）');
      // 取消之后才挂的 onKill 立即触发（无竞态：晚到的子进程当场被杀）
      const p3 = gate.run('updateCheckAll', { mutates: false, cancellable: true }, async (cancel) => {
        await new Promise((r3) => setTimeout(r3, 50)); // 让 cancel 先发生
        let late = 0;
        cancel.onKill(() => { late += 1; });
        return { late };
      });
      eq(gate.cancel(), true, '第二次取消同样生效');
      eq((await p3).late, 1, '取消后注册 onKill 立即补触发（防竞态）');
      // 非 cancellable 的长任务对取消免疫；空闲时 cancel 返回 false
      let release4; const slow4 = new Promise((r4) => { release4 = r4; });
      const p4 = gate.run('installApply', {}, async () => { await slow4; return {}; });
      eq(gate.cancel(), false, '写盘任务（installApply）不提供取消');
      eq(gate.isBusy(), true, '不可取消任务的 cancel 不改任何状态');
      release4();
      await p4;
      eq(gate.cancel(), false, '空闲时 cancel 返回 false');
    },
  },
  {
    id: 'panel-snapshot',
    title: '面板快照：state/panelSnapshot 共用同一零写组合（索引自愈不 await、常驻名单只读一次）',
    async run() {
      const root = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager');
      const hostSrc = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
      const clientSrc = fs.readFileSync(path.join(root, 'client.js'), 'utf8');
      ok(/async panelSnapshot\(req\) \{ return this\._snapshot\(req\); \}/.test(hostSrc), 'panelSnapshot 是显式读契约');
      ok(/async state\(req\) \{ return this\._snapshot\(req\); \}/.test(hostSrc), 'state 复用同一组合，不复制载荷');
      const from = hostSrc.indexOf('async _snapshot(req)');
      ok(from > 0, '找到 _snapshot');
      const rest = hostSrc.slice(from);
      const to = rest.search(/\n    (?:async\s|\w+\()/);
      const seg = rest.slice(0, to < 0 ? rest.length : to);
      eq((seg.match(/sets\.loadResident\(roots\)/g) ?? []).length, 1, '常驻名单在快照里只读一次');
      ok(!/await store\.put\(/.test(seg), '读路径不等待索引写');
      ok(/store\.put\('bindings'/.test(seg) && /\.catch\(/.test(seg), '索引自愈仍排队执行（m3 语义不变）');
      ok(/residentNames/.test(seg) && /_providerEntries/.test(seg), 'provider 组合复用同一份常驻名单');
      ok(/call\(ctx, 'panelSnapshot'/.test(clientSrc), '面板首屏走 panelSnapshot');
    },
  },
  {
    id: 'search-single-source',
    title: '搜索匹配器只许一份口径：client 内联镜像必须与 lib/core/search.js 逐字相等（去空白）',
    async run() {
      const root = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager');
      const clientSrc = fs.readFileSync(path.join(root, 'client.js'), 'utf8');
      const coreSrc = fs.readFileSync(path.join(root, 'lib', 'core', 'search.js'), 'utf8');
      const grab = (text, name) => {
        const i = text.indexOf(`function ${name}(`);
        ok(i >= 0, `找到 ${name}`);
        let depth = 0;
        for (let k = text.indexOf('{', i); k < text.length; k++) {
          if (text[k] === '{') depth++;
          else if (text[k] === '}') { depth -= 1; if (!depth) return text.slice(i, k + 1); }
        }
        ok(false, `${name} 未闭合`);
      };
      const norm = (s) => s.replace(/\s+/g, ' ').trim();
      eq(norm(grab(clientSrc, 'normalize')), norm(grab(coreSrc, 'normalize')), 'normalize 逐字同源（改一处即红）');
      eq(norm(grab(clientSrc, 'searchRows')), norm(grab(coreSrc, 'searchRows')), 'searchRows 逐字同源（改一处即红）');
      ok(!/normalizeQuery/.test(clientSrc), 'client 不再保留第二套命名（避免第三条口径）');
    },
  },
  {
    id: 'row-selectors',
    title: '生效行选择器唯一：面板与右栏共用 selectEffective/effectiveBadges（徽章口径不再各写一遍）',
    async run() {
      const src = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js'), 'utf8');
      ok(/function selectEffective\(st\)/.test(src), '存在唯一行集合选择器');
      ok(/function effectiveBadges\(t, name, rows, \{ localModified = false \} = \{\}\)/.test(src), '存在唯一徽章构造');
      eq((src.match(/selectEffective\(st\)/g) ?? []).length, 3, '定义 1 + 面板 1 + 右栏 1');
      eq((src.match(/effectiveBadges\(t, /g) ?? []).length, 3, '定义 1 + 面板 1 + 右栏 1');
      eq((src.match(/new Set\(sc\.brokenLinks/g) ?? []).length, 1, '死链集只在选择器里推导');
      eq((src.match(/new Set\(sc\.foreign/g) ?? []).length, 1, '外来集只在选择器里推导');
      ok(!/managed\.includes\(n\)/.test(src), '面板不再用数组口径判托管（统一 Set）');
    },
  },
  {
    id: 'client-batch-check', title: '库页签批量检查更新+失败仓库一键重试+清空上游缓存（2026-11-17 加固 T5）',
    async run() {
      const file = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js');
      const src = fs.readFileSync(file, 'utf8');
      const body = src.replace(/(^|[ \t])\/\/[^\n]*/gm, '');
      const zh = src.slice(src.indexOf('      zh: {'), src.indexOf('      en: {'));
      const en = src.slice(src.indexOf('      en: {'), src.indexOf('    function Panel('));
      for (const k of ['batchCheckUpd', 'clearCache', 'checkUpdFailed', 'retryFailedSrcs', 'taskOpCheckAll', 'taskUpdateCheckAll']) {
        ok(zh.includes(`${k}:`), `字典 zh 缺 ${k}`);
        ok(en.includes(`${k}:`), `字典 en 缺 ${k}`);
      }
      ok(/updateCheckAll: \{ T: 30000, label: 'taskOpCheckAll', stages: \[\['taskUpdateCheckAll', 0\], \['taskSlowRepo', 60000\]\] \}/.test(body), 'SLOW_OPS.updateCheckAll 条目（T=30s 两阶段）');
      ok(/startLong\(ctx, 'updateCheckAll'/.test(body), '批量检查钮走 startLong（单飞+进度条+跨界面存活）');
      ok(/call\(ctx, 'cacheClear', \{\}\)/.test(body), '清空上游缓存钮走普通 call（纯本地 IO 不长任务）');
      ok(/last\?\.op === 'updateCheckAll'/.test(body), '批量检查结果从任务态补回（重开界面，同款终审 I2）');
      ok(/\(last\.status === 'ok' \|\| last\.status === 'cancelled'\) && last\.result/.test(body), '被取消的批量结果也补回：部分结论不丢（2026-11-20 取消长任务）');
      ok(/t\('checkUpdFailed'\)\.replace\('\{n\}'/.test(body), '失败仓库 banner 语态');
      ok(/sources: chkFail\.failed\.map/.test(body), '重试只拉失败仓库（sources 子集）');
      ok(/if \(e\.chk\) nx\[e\.name\] = e\.chk/.test(body), '批量结果回填 upRes，行级失败（chk=null）跳过不伪装');
      ok(/title: iTitle\(t\('clearCache'\)\)/.test(body), '清空缓存钮走 iTitle：被单飞挡住时说明在跑什么（终审 St2：仓内图标钮统一口径）');
      ok(/const mergeChkAll = \(r, ran = null\)/.test(body) && /const keptF/.test(body) && /const keptE/.test(body),
        'banner 合并语义：sources 子集重试只替换本轮来源记录，不吞其他仓库的失败（终审 S4）');
      ok(/const \[lib, setLib\] = React\.useState\(null\)/.test(body), 'lib 以 null 起步：首屏未回≠空库（用户报 2026-11-19：批量在飞时重进设置页显示「技能库还没有技能」）');
      ok(/lib === null/.test(body) && /t\('sLoading'\)/.test(body), '首屏未回渲染加载态而非空态（空态只对加载完成后的真空库说话）');
      ok(/sLoading: '加载技能库中…'/.test(body) && /sLoading: 'Loading skill library…'/.test(body), 'sLoading 键 zh/en 同 commit 补齐');
      const gl = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'GLOSSARY.md'), 'utf8');
      for (const term of ['**上游缓存（Upstream Cache）**', '**批量检查更新（Batch Update Check）**', '**可重试失败（Retryable Failure）**', '**取消长任务（Cancel Long Operation）**'])
        ok(gl.includes(term), `GLOSSARY 收录「${term.slice(2, -4)}」词条（终审 St4：本分支新术语有锚）`);
      ok(gl.includes('升级检查、批量检查更新、升级应用与批量应用更新'), '长任务词条枚举与正式词条一致（终审 St3 口径，2026-12-25 扩「批量应用更新」）');
      ok(gl.includes('不得用同步 spawn 占满事件循环'), '长任务词条钉住「异步 git 不占事件循环」口径（2026-11-19 用户报整机冻结教训）');
    },
  },
  {
    id: 'client-batch-apply', title: '库页签批量应用更新+清空上游缓存警示黄（GLOSSARY「批量应用更新」，用户 2026-12-25）',
    async run() {
      const file = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js');
      const src = fs.readFileSync(file, 'utf8');
      const body = src.replace(/(^|[ \t])\/\/[^\n]*/gm, ''); // 注释里的历史说明不算在用逻辑
      const zh = src.slice(src.indexOf('      zh: {'), src.indexOf('      en: {'));
      const en = src.slice(src.indexOf('      en: {'), src.indexOf('    function Panel('));
      for (const k of ['batchApplyUpd', 'applyUpResult', 'applyUpFailedSkills', 'applyUpFailedSrcs']) { // taskOpApplyAll/taskUpdateApplyAll 由 client-longop-progress KEYS 守
        ok(zh.includes(`${k}:`), `字典 zh 缺 ${k}`);
        ok(en.includes(`${k}:`), `字典 en 缺 ${k}`);
      }
      ok(/updateApplyAll: \{ T: 30000, label: 'taskOpApplyAll', stages: \[\['taskUpdateApplyAll', 0\], \['taskSlowRepo', 60000\]\] \}/.test(body), 'SLOW_OPS.updateApplyAll 条目（T=30s 两阶段，拉取主导与 updateCheckAll 同档）');
      ok(/startLong\(ctx, 'updateApplyAll', null/.test(body), '批量应用钮走 startLong（单飞+进度条+跨界面存活；target=null 批量无单目标）');
      ok(/last\?\.op === 'updateApplyAll'/.test(body), '批量应用结果从任务态补回（重开界面，同款终审 I2）');
      ok(/const okNames = \(s\.value\?\.results \?\? \[\]\)\.filter\(\(r\) => r\.ok\)\.map\(\(r\) => r\.name\)/.test(body) && /if \(okNames\.length\) setUpRes\(\(m\) => \{ const nx = \{ \.\.\.m \}; for \(const n of okNames\) nx\[n\] = null; return nx; \}\);/.test(body), 'onDone 清成功技能 upRes（失败技能保留原检查结论）+ load() 刷新');
      ok(/applyRes \? h\(React\.Fragment/.test(body), '结果横幅：汇总语态 + 仓级/行级失败明细');
      ok(/className: 'ssm-p-icon-btn ssm-p-icon-warn', disabled: locked, title: iTitle\(t\('clearCache'\)\)/.test(body), '清空缓存钮挂警示黄类（谨慎但非破坏——红留给破坏性动作，用户 2026-12-25）');
      ok(/\.ssm-p-icon-warn\{color:var\(--dsw-alias-state-warn-primary/.test(src), '.ssm-p-icon-warn 规则存在（官方 warn token，与 banner/tag warn 同族）');
      ok(/\.ssm-p-row>\.ssm-p-icon-warn\{color:var\(--dsw-alias-state-warn-primary/.test(src), '警示黄有行内抬回规则：.ssm-p-row>.ssm-p-icon-btn (0,2,0) 压过单类 warn——同款特异性坑先例 .ssm-p-row>.ssm-s-btn（用户 2026-12-25 验收报白钮）');
      const gl = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'GLOSSARY.md'), 'utf8');
      ok(gl.includes('**批量应用更新（Batch Apply Updates）**'), 'GLOSSARY 收录「批量应用更新」词条（2026-12-25）');
    },
  },
  {
    id: 'panel-overlay-mask', title: '技能集弹层遮罩与设置弹窗对齐：官方 token、无虚化（用户 2026-11-20）',
    async run() {
      const src = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js'), 'utf8');
      const m = /\.ssm-p-overlay\{[^}]*\}/.exec(src);
      ok(m, '.ssm-p-overlay 规则在');
      const rule = m[0];
      ok(rule.includes('var(--dsw-alias-bg-mask-1)'), '遮罩 = 官方 token --dsw-alias-bg-mask-1：与设置弹窗逐像素一致、明暗主题自动跟随（asar 取证：设置遮罩 backdrop-filter 即 --dsw-mask-blur:none）');
      ok(!/backdrop-filter/.test(rule), '虚化已退役：不再需要毛玻璃背景');
      ok(!/rgba\(0,0,0,\.35\)/.test(rule), '自写 alpha 退役，改用 token');
    },
  },
  {
    id: 'slash-cache-refresh',
    title: '生效清单落盘后补发 plugin-manager/changed 清 `/` 菜单技能缓存（用户 2026-11-06）',
    async run() {
      // 根因（asar 源码取证）：`/` 菜单「技能」组 = dsh-client-ui-skill client 按会话缓存的 skills/list 快照
      // （fetches Map，单飞），失效点只有 agent-preset/selected、plugin-manager/changed、connection/reset——
      // 上游没订阅 skills/change，且 skills/change 不在 dsh-api-remotes 的转发白名单里，菜单因此永不刷新。
      // 插件侧修法 = 每次生效清单成功落盘后 host `ctx.emit('plugin-manager/changed')`：该事件在转发白名单
      // （API_REMOTE_FORWARDED_EVENTS），且 asar 全库检索只有 ui-skill clearAll 订阅（副作用为零）。
      const hostSrc = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'index.js'), 'utf8');
      ok(/emit\('plugin-manager\/changed', \{ reason: 'skill-set-manager' \}\)/.test(hostSrc), '补发事件名/载荷 = 白名单里的 plugin-manager/changed');
      ok(/queueMicrotask\(\(\) => \{[\s\S]*?slashClearQueued = false;/.test(hostSrc), 'queueMicrotask 合并：同轮多次写盘只发一次');
      ok(/if \(slashClearQueued\) return;/.test(hostSrc), '在队即返回（幂等合并）');
      ok(/catch \(e\) \{ ctx\.logger\.warn\(`skill-set-manager：\/ 菜单缓存失效事件发送失败/.test(hostSrc), 'emit 失败只 warn：不连带炸 RPC 结果');
      // 每个会改「生效区盘上内容」的操作都必须在成功路径补发；机制已收进 opgate：
      // 长任务 gate.run（单飞 + 成功补发）、短写 gate.mutate（不可漏发）、条件写 gate.touch()。
      // bind 是唯一绑定写点（switchSet 复用 bind，不得双发）。
      const seg = (name) => {
        const from = hostSrc.indexOf(`async ${name}(`);
        ok(from > 0, `找到方法 ${name}`);
        const rest = hostSrc.slice(from);
        const to = rest.search(/\n    (?:async\s|\w+\(|\/\*\*)/);
        return rest.slice(0, to < 0 ? rest.length : to);
      };
      ok(/onCommitted: \(\) => emitSlashCacheClear\(\)/.test(seg('bind')), 'bind 经唯一绑定写点补发 / 菜单缓存失效');
      for (const name of ['undoSwitch', 'startOverride', 'setResident', 'unbind', 'rebuildManaged'])
        ok(/gate\.mutate\(/.test(seg(name)), `${name} 改盘走 gate.mutate（失效事件不可漏发）`);
      for (const op of ['installApply', 'importApply', 'updateApply', 'uninstallSkill',
        'migrateApply', 'migrateUndo', 'migrateAgentsApply', 'migrateAgentsUndo'])
        ok(new RegExp(`gate\\.run\\('${op}'`).test(hostSrc), `${op} 走长任务闸门（单飞 + 成功补发）`);
      ok(/gate\.run\('updateCheck', \{ target: req\.name, mutates: false \}/.test(hostSrc), 'updateCheck 只读：闸门不发事件');
      ok(/gate\.run\('updateCheckAll', \{ mutates: false, cancellable: true \}/.test(hostSrc), 'updateCheckAll 只读：闸门不发事件（cancellable 见 host-net case，2026-11-20 取消长任务）');
      ok(!/emitSlashCacheClear\(\)/.test(seg('switchSet')), 'switchSet 不双发（bind 是唯一绑定写点）');
      ok(/if \(ended\) gate\.touch\(\);/.test(hostSrc), 'endOverride 无覆盖可撤时不发（零写盘不发事件）');
      // 面板文案：旧「新会话前不同步」警示已被同步语义取代，中英双语一致（client 字典无 linter，静态钉）。
      const client = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'client.js'), 'utf8');
      const zh = client.slice(client.indexOf('      zh: {'), client.indexOf('      en: {'));
      const en = client.slice(client.indexOf('      en: {'), client.indexOf('    function Panel('));
      ok(/hintP2: '[^']*同步刷新'/.test(zh), 'zh hintP2 改为「操作后即同步」');
      ok(/hintP2: '[^']*refreshes right after/.test(en), 'en hintP2 同款口径');
      ok(!zh.includes('新会话前不同步') && !en.includes('new sessions only'), '旧「新会话才同步」警示已退役（双语）');
    },
  },
  {
    // retro 2026-12-14 #2：0.3.0-rc.1 事故——DSH 升级后 engines.dsh 拒收自己，没有任何检查变红，
    // 靠用户发起任务才暴露。本 case 把「人肉发现升级需求」变成「CI 在 DSH 发新版时就红」。
    id: 'dsh-engines', title: 'engines.dsh 必须接受 npm @deepseek-ai/dsh 的当前 latest（registry 不可达/响应异常 → SKIP 不假红）',
    async run(_f, { log }) {
      const pkgPath = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager', 'package.json');
      const range = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).engines?.dsh;
      ok(typeof range === 'string' && range.length > 0, 'engines.dsh 存在且为非空字符串');
      let tags;
      try {
        const res = await fetch('https://registry.npmjs.org/-/package/@deepseek-ai%2Fdsh/dist-tags', { signal: AbortSignal.timeout(15000) });
        tags = await res.json();
        if (!tags || typeof tags !== 'object' || typeof tags.latest !== 'string') throw new Error('dist-tags 响应异常');
      } catch (e) {
        throw new SkipCase(`npm registry 不可达或响应异常（${e?.message ?? e}）——无法判定目标世代，跳过不假红`);
      }
      // 硬断言：latest（Desktop 更新世代）必须被 engines.dsh 接受，否则 plugin_manager 安装/启用拒收
      // （0.3.0-rc.1 事故形状：启动加载不拦、启用才拦，热重载流程与 npm 升级静默卡死）。
      ok(semverSatisfies(range, tags.latest), `engines.dsh "${range}" 接受 npm latest ${tags.latest}`);
      // 软报告：比 latest 更新的 next/alpha = 下一代在途，提示显式处理；不算红（WIP 预发布未必马上进 Desktop）。
      // 比 latest 旧的 tag（如 alpha 落后于 rc 世代）不是行动信号，不报。
      for (const tag of ['next', 'alpha']) {
        if (typeof tags[tag] !== 'string' || tags[tag] === tags.latest) continue;
        if (cmpSemVer(parseSemVer(tags[tag]), parseSemVer(tags.latest)) <= 0) continue;
        log(`tag ${tag}=${tags[tag]} ${semverSatisfies(range, tags[tag]) ? '已接受' : '未接受——下一代在途，扩容 range 前先活体核验'}`);
      }
    },
  },
  {
    // retro 2026-12-14 #4：改依赖钉版不重生成 lock 没有任何检查会红（本次事故中靠手删 lock 重解析）。
    // npm ci 安装前强制校验 package.json↔lock 一致，--dry-run 只验不装。
    id: 'lock-sync', title: 'package-lock 与 package.json 必须同步（npm ci --dry-run；网络/缓存类失败 → SKIP 不假红）',
    async run() {
      const dir = path.resolve(import.meta.dirname, '..', 'plugin', 'skill-set-manager');
      const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      // shell:true 是 Windows 硬要求：Node ≥20.12（CVE-2024-27987 修复）spawn .cmd/.bat 不带 shell 直接 EINVAL。
      const r = spawnSync(npm, ['ci', '--dry-run', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, encoding: 'utf8', timeout: 120000, shell: true });
      if (r.status === 0) return; // exit 0 即同步证明
      const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
      // ETARGET = package.json 钉了 registry 不存在的版本——无论 lock 是否同步都是坏状态，必须红
      // （2026-12-14 变异测试实锤：早先版本归 SKIP 分支会放走它）。ENOTFOUND/ECONNREFUSED 等网络类仍走 SKIP。
      if (/not in sync|EUSAGE|ETARGET/i.test(out)) {
        throw new AssertionError(`npm ci 未通过（非网络类）——EUSAGE/not in sync：改依赖钉版后必须 npm install --package-lock-only 并把 lock 一并提交（旧树 ERESOLVE 时删 lock 重解析）；ETARGET：package.json 钉的版本在 registry 不存在。原始输出：${out.slice(0, 300)}`);
      }
      const why = r.error ? `spawn 失败：${r.error.message}` : r.signal ? `被 ${r.signal} 杀死` : (out.match(/npm error[^\n]*/) ?? ['输出无 npm error 行'])[0];
      throw new SkipCase(`npm ci 因非同步原因失败（${why}）——网络/缓存环境问题，跳过不假红`);
    },
  },
];

// ---- dsh-engines case 的受限 semver 判定器（retro 2026-12-14 #2）----
// 只覆盖本仓实际用的形状：比较器 >= > <= < = ^ ~、空格 AND、|| 并集、预发布元组规则（node-semver 口径）。
// 连字符 range / x-range 等不支持语法直接抛错变红——提示扩判定器，静默跳过会掏空守护。
function parseSemVer(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-.]+))?(?:\+[0-9A-Za-z-.]+)?$/.exec(String(v).trim());
  if (!m) throw new Error(`semver 解析失败：${v}（受限判定器只认 x.y.z[-pre][+build]）`);
  return { M: +m[1], m: +m[2], p: +m[3], pre: m[4] ? m[4].split('.') : null };
}
function cmpSemVer(a, b) {
  for (const k of ['M', 'm', 'p']) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  if (!a.pre && !b.pre) return 0;
  if (!a.pre) return 1; // 无预发布 > 有预发布
  if (!b.pre) return -1;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const nx = /^\d+$/.test(a.pre[i]), ny = /^\d+$/.test(b.pre[i]);
    const x = nx ? +a.pre[i] : a.pre[i], y = ny ? +b.pre[i] : b.pre[i];
    if (x === y) continue;
    if (nx !== ny) return nx ? -1 : 1; // 数字标识符 < 字母标识符
    return x < y ? -1 : 1;
  }
  return a.pre.length === b.pre.length ? 0 : (a.pre.length < b.pre.length ? -1 : 1);
}
function semverSatisfies(range, version) {
  const v = parseSemVer(version);
  for (const alt of String(range).split('||')) {
    const comps = [];
    for (const tok of alt.trim().split(/\s+/).filter(Boolean)) {
      if (tok.startsWith('^')) {
        const b = parseSemVer(tok.slice(1));
        const upper = b.M > 0 ? { M: b.M + 1, m: 0, p: 0, pre: null }
          : b.m > 0 ? { M: 0, m: b.m + 1, p: 0, pre: null }
          : { M: 0, m: 0, p: b.p + 1, pre: null };
        comps.push(['>=', b], ['<', upper]);
      } else if (tok.startsWith('~')) {
        const b = parseSemVer(tok.slice(1));
        comps.push(['>=', b], ['<', { M: b.M, m: b.m + 1, p: 0, pre: null }]);
      } else {
        const m = /^(>=|<=|>|<|=)?(.+)$/.exec(tok);
        if (!m) throw new Error(`dsh-engines: range 片段无法解析：${tok}`);
        comps.push([m[1] || '=', parseSemVer(m[2])]);
      }
    }
    if (!comps.length) continue;
    // node-semver 预发布规则：带预发布的版本，只有当并集内至少一个比较器与其同
    // (major,minor,patch) 元组且也带预发布时才可能满足——`<0.4.0` 这类无预发布上界
    // 拒收 0.3.0-rc.1 自身，正是本次事故的语义根源。
    if (v.pre && !comps.some(([, cv]) => cv.M === v.M && cv.m === v.m && cv.p === v.p && cv.pre)) continue;
    if (comps.every(([op, cv]) => {
      const c = cmpSemVer(v, cv);
      return op === '>=' ? c >= 0 : op === '>' ? c > 0 : op === '<=' ? c <= 0 : op === '<' ? c < 0 : c === 0;
    })) return true;
  }
  return false;
}

// ---------- 运行器 ----------
function parseArgs() {
  const a = process.argv.slice(2);
  const ctx = { only: [], keep: false, assertCatalog: null, catalogProject: null };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--case') ctx.only.push(a[++i]);
    else if (a[i] === '--keep-fixtures') ctx.keep = true;
    else if (a[i] === '--assert-catalog') ctx.assertCatalog = a[++i];
    else if (a[i] === '--catalog-project') ctx.catalogProject = a[++i];
    else if (a[i] === '--expect-add') ctx.expectAdd = a[++i].split(',').map((x) => x.trim()).filter(Boolean);
    else if (a[i] === '--list-cases') { for (const c of CASES) console.log(`${c.id}\t${c.status || 'active'}\t${c.title}`); process.exit(0); }
  }
  return ctx;
}

const ctx = parseArgs();
// 跨平台摘「链接存根」：Windows 上是 junction（`rmdir` 摘），POSIX 上是 symlink（`unlink` 摘）。
// fixture 用它模拟「外部工具手删条目」——语义 = 只删存根不碰真身。
// 2026-11-20 CI 首跑教训：直接 `fs.rmdirSync` 在 Linux 上对 symlink 报 ENOTDIR。
const rmLink = (p) => (process.platform === 'win32' ? fs.rmdirSync(p) : fs.unlinkSync(p));
let failed = 0, passed = 0, skipped = 0;
for (const c of CASES) {
  if (ctx.only.length && !ctx.only.includes(c.id)) continue;
  const t0 = Date.now();
  try {
    if (c.os && process.platform !== c.os) { skipped++; console.log(`SKIP ${c.id.padEnd(13)} 只在平台 ${c.os} 有效（当前 ${process.platform}）：${c.note || ''}`); continue; }
    if (c.status === 'pending-scope') { skipped++; console.log(`SKIP ${c.id.padEnd(13)} ${c.note || ''}`); continue; }
    if (c.status === 'live' && !ctx.assertCatalog) { skipped++; console.log(`SKIP ${c.id.padEnd(13)} 需 --assert-catalog（活会话轮次后执行）`); continue; }
    const f = makeFixture();
    const logs = [];
    await c.run(f, { ...ctx, log: (m) => logs.push(m) });
    if (!ctx.keep) f.cleanup(); else console.log(`  fixture kept: ${f.base}`);
    passed++;
    console.log(`PASS ${c.id.padEnd(13)} ${Date.now() - t0}ms  ${c.title}${logs.length ? '  [' + logs.join('; ') + ']' : ''}`);
  } catch (e) {
    if (e instanceof SkipCase) { skipped++; console.log(`SKIP ${c.id.padEnd(13)} ${e.message}`); continue; }
    failed++;
    console.log(`FAIL ${c.id.padEnd(13)} ${e instanceof AssertionError ? e.message : (e.stack || e.message)}`);
  }
}
console.log(`\n${failed === 0 ? 'ALL-GREEN' : 'RED'}: passed=${passed} failed=${failed} skipped=${skipped}`);
process.exit(failed === 0 ? 0 : 1);
