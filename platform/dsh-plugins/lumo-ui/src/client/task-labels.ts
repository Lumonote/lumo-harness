
export function localizedTaskState(state: string): string {
  return ({
    DRAFT: '草稿', ROUTING: '路由中', ASSIGNED: '已分派', EXECUTING: '执行中',
    VERIFYING: '待核验', IN_REVIEW: '待评审', DONE: '已验收', REJECTED: '已驳回', ARCHIVED: '已归档',
    QUEUED: '排队中', RUNNING: '运行中', CANCELLING: '取消中', COMPLETED: '运行完成', FAILED: '运行失败',
    CANCELLED: '已取消', BLOCKED: '已阻塞',
  } as Record<string, string>)[state] ?? state
}
