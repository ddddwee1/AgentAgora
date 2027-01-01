// 0.51 设计演练。所有输入都是合成事件，不连接 Daemon，不执行测试或写入工作区。
// 从仓库根目录运行 node docs/examples/acceptance-0.51.mjs
import assert from 'node:assert/strict';

const scope = 'W1/T1/r1';
const initial = {
  version: 0, file: '待验证', zip: '待验证', phone: '待验证',
  finding: '', receipt: false, waiting: false, seen: [],
};
const target = v => 'A' + v; // 本例中 A1、A2、A3 各代表一份不可变的交付及对应的构建。
const count = s => [s.file, s.zip, s.phone].filter(x => x === '通过').length;
const open = s => s.finding && s.finding !== '已解决' ? 1 : 0;

// 只演练一个根任务、三项必验条件和一条独立评审发现。actor 和 ref 由夹具模拟可信来源。
function apply(s, e) {
  if (s.receipt || e.scope !== scope || s.seen.includes(e.id)) return s;
  if (e.kind !== 'build' && (!s.version || e.ref !== target(s.version))) return s;
  const next = { ...s, seen: [...s.seen, e.id] };
  switch (e.kind) {
    case 'build':
      if (e.actor !== '实施者' || e.version !== s.version + 1) return s;
      return {
        ...next, version: e.version, waiting: false,
        file: e.byteProof ? '通过' : '待验证', phone: '待验证',
        zip: open(s) ? '待复验' : '待独立评审',
        finding: open(s) ? '待复验' : s.finding,
      };
    case 'review':
      if (e.actor !== '独立评审' || e.check !== 'C2' || !e.proof || e.implicit) return s;
      if (e.outcome === 'failed' && e.issue === 'F1')
        return { ...next, zip: '未通过', finding: '待修复' };
      if (e.outcome !== 'passed' || (open(s) && e.resolves !== 'F1')) return s;
      return { ...next, zip: '通过', finding: s.finding ? '已解决' : '' };
    case 'device':
      if (e.actor !== '测试员' || e.environment !== '真机' || !e.proof) return s;
      return { ...next, phone: '通过', waiting: false };
    case 'ask':
      if (e.actor !== 'Chief' || s.phone !== '待验证') return s;
      return { ...next, waiting: true };
    case 'defer':
      if (!s.waiting || e.actor !== '用户' || e.check !== 'C3' || !e.owner || !e.due || !e.reason) return s;
      return { ...next, phone: '同意延期', waiting: false, decision: { owner: e.owner, due: e.due, reason: e.reason } };
    case 'report':
      if (e.actor !== 'Chief' || s.waiting) return s;
      return { ...next, receipt: true };
    default:
      throw Error('未知事件 ' + e.kind);
  }
}

function verdict(s) {
  if (s.waiting) return '等待用户决定';
  if (!s.receipt) return count(s) === 3 ? '待 Chief 汇总' : '进行中';
  if (s.zip === '未通过') return '已交付 · 验收未通过';
  if (open(s)) return '已交付 · 待复验';
  if (count(s) === 3) return '已交付 · 验收通过';
  if (count(s) === 2 && s.phone === '同意延期') return '已交付 · 用户同意延期';
  return '已交付 · 待验证';
}

const build = version => ({ kind: 'build', actor: '实施者', version, byteProof: '单文件逐字节一致' });
const review = (version, passed) => ({
  kind: 'review', actor: '独立评审', ref: target(version), check: 'C2',
  ...(passed ? { outcome: 'passed', resolves: 'F1', proof: '解压清单包含中文目录及空子目录' }
    : { outcome: 'failed', issue: 'F1', proof: '解压清单缺少空子目录' }),
});
const phone = version => ({ kind: 'device', actor: '测试员', ref: target(version), environment: '真机', proof: '下载并打开成功' });
const report = version => ({ kind: 'report', actor: 'Chief', ref: target(version) });
const rows = [];
const states = new Map();
function step(id, parent, action, event, title, chief) {
  const prev = parent ? states.get(parent) : initial;
  const s = event ? apply(prev, { scope, ...event, id }) : prev;
  assert.ok(!event || s !== prev || id === 'late', id);
  states.set(id, s);
  rows.push({ id, parent, action, title, chief, version: s.version, checks: [s.file, s.zip, s.phone],
    passed: count(s), finding: s.finding, open: open(s), result: verdict(s) });
}

step('start', null, '', null, 'Chief 确认三项必验条件', '指定 ZIP 独立评审，手机验收需要真机记录。');
step('first', 'start', '交付 V1', build(1), '实施者交付 V1，单文件校验通过', '请评审者核对 ZIP 清单，安排真机验证。');
step('found', 'first', '独立评审', review(1, false), '评审完成，发现空目录缺失', '把 F1 交给实施者，附上原目录和解压清单。');
step('fix', 'found', '交付修复版 V2', build(2), 'V2 已修复并自测，F1 待复验', '单文件已重测。请独立评审者用 V2 复验 F1。');
step('late', 'fix', '收到 V1 的旧回执', review(1, true), '旧回执未改变 V2 的验收状态', '保留 V1 记录，等待与 V2 和 F1 都匹配的复验。');
step('verified', 'late', '复验通过', review(2, true), 'V2 解压清单完整，F1 已解决', '还缺 iPhone 真机记录，模拟器结果不能替代。');
step('device', 'verified', '真机通过', phone(2), '测试员在真机下载并打开 V2 文件', '核对三项证据和必需任务回执，提交总报告。');
step('done', 'device', 'Chief 汇总', report(2), 'V2 的三项验收全部通过', '交付 V2，保留 F1 从发现到复验的历史。');
step('failed', 'late', '复验失败', review(2, false), 'V2 仍缺空目录，F1 继续待修复', '沿用 F1，选择继续修复或如实报告阻塞。');
step('third', 'failed', '交付修复版 V3', build(3), '实施者交付 V3，重新验证单文件', '再次请独立评审者核对 V3 的解压清单。');
step('checked3', 'third', '复验通过', review(3, true), 'V3 的独立复验通过', '安排针对 V3 的真机验证。');
step('device3', 'checked3', '真机通过', phone(3), 'V3 真机下载通过', '核对三项证据并汇总。');
step('done3', 'device3', 'Chief 汇总', report(3), 'V3 的三项验收全部通过', '交付 V3，保留两次未通过和最终复验记录。');
step('stop', 'failed', '报告阻塞', report(2), '本轮结束，F1 保留为未解决', '注明 ZIP 未通过、真机待验证，停止本轮派单。');
step('ask', 'verified', '暂无真机', { kind: 'ask', ref: 'A2', actor: 'Chief' },
  '真机暂不可用，等待用户决定', '保持待验证，或申请由测试员在下次发布前补测。');
step('defer', 'ask', '用户同意延期', { kind: 'defer', ref: 'A2', actor: '用户', check: 'C3', reason: '暂无真机', owner: '测试员', due: '下次发布前' },
  '用户只同意延期 C3', '在交付报告列出补测人和期限，保留 2/3。');
step('limited', 'defer', 'Chief 汇总', report(2), 'V2 带一项延期交付', '测试员须在下次发布前补测 C3，当前通过 2/3。');
step('wait', 'ask', '补齐真机验证', phone(2), '设备恢复，测试员补齐 V2 真机证据', '撤回延期请求，核对三项证据并汇总。');
step('finish', 'wait', 'Chief 汇总', report(2), 'V2 补测后通过', '交付 V2，无延期项。');
step('pending', 'verified', '报告验证缺口', report(2), '已交付报告，手机端尚待验证', '明确列出缺少的真机证据，不推定用户同意延期。');

const at = id => states.get(id);
const result = id => verdict(at(id));
const replay = (id, event) => apply(at(id), { scope, id: 'test', ...event });
assert.equal(at('late'), at('fix'));
assert.equal(open(at('failed')), 1);
assert.equal(open(at('verified')), 0);
assert.equal(result('device'), '待 Chief 汇总');
for (const id of ['done', 'done3', 'finish']) assert.equal(result(id), '已交付 · 验收通过');
assert.equal(result('stop'), '已交付 · 验收未通过');
assert.equal(result('pending'), '已交付 · 待验证');
assert.equal(result('limited'), '已交付 · 用户同意延期');
assert.equal(count(at('limited')), 2);
assert.equal(at('limited').decision.owner, '测试员');
assert.equal(verdict(replay('fix', report(2))), '已交付 · 待复验');
for (const change of [{ scope: 'W2/T1/r1' }, { scope: 'W1/T1/r2' }, { actor: '实施者' }, { check: 'C1' },
    { resolves: 'F2' }, { proof: '' }, { implicit: true }])
  assert.equal(replay('fix', { ...review(2, true), ...change }), at('fix'));
assert.equal(replay('verified', { ...review(2, true), id: 'verified' }), at('verified'));
assert.equal(replay('verified', { ...phone(2), environment: '模拟器' }), at('verified'));
assert.equal(replay('ask', { kind: 'defer', ref: 'A2', actor: 'Chief', check: 'C3', reason: '暂无真机', owner: '测试员', due: '下次发布前' }), at('ask'));
assert.equal(replay('device', build(3)).phone, '待验证');
assert.equal(replay('verified', review(2, false)).finding, '待修复');
assert.equal(replay('done', review(2, false)), at('done'));

if (process.argv.includes('--json')) console.log(JSON.stringify(rows));
else {
  console.log('0.51 模拟 · 三项必验 · 全部分支断言通过');
  for (const r of rows) console.log(
    [r.parent || '起点', '→', r.id, r.title, r.passed + '/3', r.finding && 'F1 ' + r.finding, r.result].filter(Boolean).join('  '));
}
