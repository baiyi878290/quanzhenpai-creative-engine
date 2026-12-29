/**
 * Skills 工具：把技能库（SKILL.md 文档型技能）暴露给 Agent。
 * list_skills 用于发现，run_skill 返回技能正文供 Agent 按规范执行；
 * 只有 enabled 的技能可用，进化候选需人工采纳后才会出现在这里。
 */
import type { SkillLibrary } from '../desktop/skills.js';
import { truncate, type AgentTool } from './types.js';

export function skillsTools(lib: SkillLibrary): AgentTool[] {
  return [
    {
      schema: {
        type: 'function',
        function: {
          name: 'list_skills',
          description: '列出当前已启用的技能（id / 名称 / 用途）。制片、质检等专项工作前先查有没有可用规范。',
          parameters: { type: 'object', properties: {} },
        },
      },
      async run() {
        const items = lib.list().filter((item) => item.enabled);
        if (!items.length) return '当前没有已启用的技能。';
        return items.map((item) => `${item.id}\t${item.name}${item.desc ? `（${item.desc}）` : ''}`).join('\n');
      },
    },
    {
      schema: {
        type: 'function',
        function: {
          name: 'run_skill',
          description: '读取并应用某个技能：返回该技能的完整规范正文，后续工作必须遵循。',
          parameters: {
            type: 'object',
            properties: { id: { type: 'string', description: '技能 id，来自 list_skills' } },
            required: ['id'],
          },
        },
      },
      async run(args) {
        const id = String(args.id ?? '');
        const doc = lib.read(id);
        if (!doc) return `没有该技能：${id}，先用 list_skills 查看可用列表。`;
        if (!doc.enabled) return `技能 ${doc.name} 未启用（进化候选需人工采纳后才会启用）。`;
        return `## 技能：${doc.name}${doc.desc ? `（${doc.desc}）` : ''}\n${truncate(doc.body, 4000)}`;
      },
    },
  ];
}
