/** 汇总 AssistantRuntime 落盘的真实运行指标；不传参时读取默认验证数据目录。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const defaultFile = path.join(process.env.USERPROFILE || os.homedir(), 'Documents', 'mCodex Studio', 'assistant', 'metrics.jsonl');
const file = path.resolve(process.argv[2] || process.env.MCODEX_ASSISTANT_METRICS || defaultFile);
if (!fs.existsSync(file)) {
  console.error(`未找到助手指标：${file}\n请先运行 node scripts/verify-assistant-node.mjs 或完成一次真实助手任务。`);
  process.exit(1);
}
const records = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)).slice(-50);
const values = (key) => records.map((record) => Number(record[key]) || 0);
const average = (items) => items.length ? Math.round(items.reduce((sum, value) => sum + value, 0) / items.length) : 0;
const percentile = (items, ratio) => {
  if (!items.length) return 0;
  const sorted = [...items].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))];
};
const report = {
  version: 1,
  generatedAt: new Date().toISOString(),
  source: file,
  comparable: '仅在相同模型、提示词、工具集和硬件下与其它运行时直接比较',
  runs: records.length,
  statuses: records.reduce((acc, record) => ({ ...acc, [record.status]: (acc[record.status] || 0) + 1 }), {}),
  average: {
    ttfbMs: average(values('ttfbMs')),
    totalMs: average(values('totalMs')),
    toolMs: average(values('toolMs')),
    turns: average(values('turns')),
    toolCount: average(values('toolCount')),
    contextPercent: average(values('contextPercent')),
  },
  p95: {
    ttfbMs: percentile(values('ttfbMs'), 0.95),
    totalMs: percentile(values('totalMs'), 0.95),
    toolMs: percentile(values('toolMs'), 0.95),
  },
  records,
};
const target = path.join(path.dirname(file), 'benchmark.json');
fs.writeFileSync(target, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify({ ok: true, target, runs: report.runs, average: report.average, p95: report.p95 }, null, 2));
