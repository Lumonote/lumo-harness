import { blankNode, newPlan, type PlanSpec } from './project-plan.ts'

export function samplePlan(): PlanSpec {
  const task = (id: string, title: string, instruction: string, criteria: string[], days: number, depends: string[]) =>
    ({ ...blankNode(id), title, instruction, criteria, days, depends, milestone: id === 'D' ? '交付' : '准备' })
  return { ...newPlan(), title: '示例项目 · 发布复盘', nodes: [
    task('A', '核对发布范围', '根据已授权的项目资料列出本次变更、时间范围和负责人。', ['列明版本与来源', '标记尚未核对的信息'], 1, []),
    task('B', '整理使用反馈', '归纳用户反馈，按影响和出现频次分类，移除个人信息。', ['每类反馈附脱敏示例', '注明样本数'], 2, ['A']),
    task('C', '复核执行成本', '核对实际用量和失败重试成本，分开记录无法归因的费用。', ['给出核算区间和单位', '记录缺失数据'], 1, ['A']),
    task('D', '提交复盘报告', '汇总反馈与投入，给出下一轮改进建议。仅提交评审，不对外发布。', ['列出结论和证据', '每项建议给出负责人及验证方式'], 1, ['B', 'C']),
  ] }
}
