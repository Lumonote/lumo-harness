/**
 * 仓库级契约：**一张表只能有一个建表方；共表的两个建表方必须收敛到同一个结构。**
 *
 * 为什么需要它：本仓库存在大量「两个实现各自 `CREATE TABLE IF NOT EXISTS` 同一张表」的
 * 结构。TS 插件与 Go 控制面服务**同库、同时在线**（compose/helm 里 `LUMO_PG_DSN` 指向
 * 同一个库），谁先启动谁定 schema，后到者的 `CREATE` 是**空操作**——它静默拿到一张
 * 自己没写过的表，此后按自己的假设读写它。
 *
 * 这类分歧在两侧各自的测试里**看不见**：`projects` 与 `governance` 的集成测试各起一个
 * 库（`deploy/test-local-pg.sh` 按模块分库），从来没有哪个用例把两份 DDL 放进同一个库。
 * 于是「测试全绿」与「生产上谁先启动谁赢」可以同时成立。
 *
 * 已经咬过三次：
 *   - `session_control_state` / `session_control_audit`：Go 五态词表 vs TS 四态 + CHECK。
 *     TS 先建表则 Go 写 `awaiting-approval` 报 23514；Go 先建表则插件的闸门把不认识的
 *     状态当「没有指令」**放行**——已暂停或等审批的会话，副作用工具照跑。
 *     修法与取证见 `dsh-plugins/control/__tests__/control-schema-contract.spec.ts`。
 *   - `task_reports`：governance 声明了它（还带 `REFERENCES … ON DELETE CASCADE`）但
 *     **零读写**，读写方只有 projects，且 projects 那份不带 FK。governance 先启动则
 *     projects 的 INSERT 对任何 governance 不认识的 task_id 直接 500。
 *   - `project_spaces`：Go 有 `UNIQUE (project_id, name)`、TS 没有。Go 的 `createSpace`
 *     把 upsert 错误映射成 409「space conflict」——TS 先建表时那条分支**静默失效**。
 *
 * 四条纪律：
 *   1. **判据从源码推导**。表名与 DDL 都现场解析，不手抄；解析到 0 条要断言失败——
 *      「没有规则要查」与「规则全通过」在退出码上完全一样。
 *   2. **结构比较交给数据库**。两份 DDL 各建一遍，再问 PG「实际长什么样」（列 / 唯一
 *      索引 / 外键）。文本比较会被缩进与 `NULL` 之类的无害差异淹没，而语义比较不需要
 *      维护「已知无害差异」清单——那种清单会在写下的那一刻开始腐烂。
 *   3. **迁移与服务 DDL 必须收敛**。没有任何 Compose 文件跑 `deploy/migrate.sh`
 *      （见 `docs/cluster-development-tasks.md`），所以迁移里的每条非建表语句都必须
 *      也出现在**该表每一个非迁移建表方**的 DDL 里。这条约定在 004 的注释里写着，
 *      但 002 与 003 当时都没做到——本文件把它变成判据。
 *   4. **没有断言的地方要写出来**。共表清单里每一张表要么有结构断言，要么有一条
 *      书面理由。说不出来的共表本身就是缺陷。
 *
 * 本机注意（见 `.workbuddy-ai/memory/local-sandbox.md`）：这台机器上 `readFileSync`
 * 每次调用约 150ms（与文件大小无关），619 个文件串行读要 90 秒以上。所以扫描一律走
 * `readText()` 的并发池 + 记忆化，本机约 6 秒、CI 上可忽略。
 */
import { readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { beforeAll, describe, expect, it } from 'vitest'

import { schemaDsn } from '../../dsh-plugins/session-log/__tests__/pg-schema.ts'
import { ddl as knowledgeDdl } from '../../dsh-plugins/knowledge/src/pg-provider.ts'

const here = dirname(fileURLToPath(import.meta.url))
const platformRoot = resolve(here, '../..')

/**
 * `shared/` 没有**运行期**的 pg 依赖（`shared/subagent-receipts.ts` 只做 type-only
 * import，编译后消失），所以从已经装了 pg 的插件包里解析。选 session-log 是为了与
 * 上面 schemaDsn 的来源保持一致——两个都指向同一个 pg 实例，避免同进程里出现两份
 * 连接池实现。
 */
type PgClient = {
  connect(): Promise<void>
  end(): Promise<void>
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>
}
const pg = createRequire(join(platformRoot, 'dsh-plugins/session-log/package.json'))('pg') as {
  Client: new (config: { connectionString: string }) => PgClient
}

const SCAN_ROOTS = ['control-plane', 'dsh-plugins', 'shared', 'data-plane', 'deploy']
const SCAN_EXT = new Set(['.go', '.ts', '.tsx', '.mts', '.sql'])
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'target', '.build', 'lib', '__pycache__', 'generated', 'assets',
])

const MIGRATION_DIR = 'deploy/migrations'

function walk(rel: string, out: string[] = []): string[] {
  for (const entry of readdirSync(join(platformRoot, rel), { withFileTypes: true })) {
    const child = `${rel}/${entry.name}`
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(child, out)
    } else if (SCAN_EXT.has(entry.name.slice(entry.name.lastIndexOf('.')))) {
      out.push(child)
    }
  }
  return out
}

/** 只扫**生产**文件：测试里自建表是刻意的（夹具要跑真实 DDL），不是建表方。 */
function isTestFile(rel: string): boolean {
  return /(^|\/)(__tests__|testdata)\//u.test(rel)
    || /_test\.go$/u.test(rel)
    || /\.spec\.tsx?$/u.test(rel)
}

const scannedFiles = SCAN_ROOTS
  .flatMap((root) => walk(root))
  .filter((rel) => !isTestFile(rel))
  .sort()

/**
 * 去注释再扫描。
 *
 * 不是为了好看：本仓库的 DDL 常量里大量出现「CREATE TABLE IF NOT EXISTS 对既有库是
 * 空操作…」这类注释，而注释里提到建表语句恰恰是在**解释**为什么不在这里建表。把注释
 * 算作声明会让扫描结果全是噪音。`://` 里的 `//` 不是注释起点，所以要求前一个字符不是
 * 冒号。
 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/(^|[^:])\/\/[^\n]*/gu, '$1')
    .replace(/--[^\n]*/gu, '')
}

/**
 * 把 Go 里 `"字面量" + 常量 + "字面量"` 的拼接折成一段文本。
 *
 * 为什么需要：`control-plane/heartbeat/heartbeat.go` 的 DDL 是拼出来的
 * （`` `CREATE TABLE IF NOT EXISTS ` + Table + ` (` ``），不折的话扫描器既看不见它建了
 * 哪张表、也看不见迁移 004 的三条 ALTER 是不是真被抄了过去——而 004 的注释恰恰承诺了
 * 后者。常量值**从源码现场取**（`const X = "..."`），不手抄。
 *
 * 认不出的标识符就原样保留，不猜。因此它只会让「找不到」保持「找不到」（响亮的失败），
 * 不会把缺失伪装成存在。
 */
function foldGoStringConcat(src: string): string {
  const consts = new Map<string, string>()
  // 两种写法都要认：`const X = "…"` 与 `const ( X = "…" )` 块里没有 const 前缀的那种。
  for (const m of src.matchAll(/^\s*(?:const\s+)?([A-Za-z_]\w*)\s*=\s*"([^"\\]*)"\s*$/gmu)) {
    consts.set(m[1]!, m[2]!)
  }
  if (consts.size === 0) return src

  const CONCAT = /(?:`[^`]*`|"[^"\\]*"|[A-Za-z_]\w*)(?:\s*\+\s*(?:`[^`]*`|"[^"\\]*"|[A-Za-z_]\w*))+/gu
  return src.replace(CONCAT, (expr) => {
    let out = ''
    for (const part of expr.split(/\s*\+\s*/u)) {
      if (part.startsWith('`')) { out += part.slice(1, -1); continue }
      if (part.startsWith('"')) { out += part.slice(1, -1); continue }
      const value = consts.get(part)
      if (value === undefined) return expr
      out += value
    }
    return out
  })
}

const READ_CONCURRENCY = 128
const textCache = new Map<string, Promise<string>>()

function readText(rel: string): Promise<string> {
  let p = textCache.get(rel)
  if (p === undefined) {
    p = readFile(join(platformRoot, rel), 'utf8')
      .then(stripComments)
      .then((src) => (rel.endsWith('.go') ? foldGoStringConcat(src) : src))
    textCache.set(rel, p)
  }
  return p
}

async function readAll(rels: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  let next = 0
  const workers = Array.from({ length: Math.min(READ_CONCURRENCY, rels.length) }, async () => {
    for (;;) {
      const i = next++
      if (i >= rels.length) return
      const rel = rels[i]!
      out.set(rel, await readText(rel))
    }
  })
  await Promise.all(workers)
  return out
}

const CREATE_TABLE = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s(]*)/giu

interface Site {
  file: string
  /** 字面量表名；名字由拼接/插值产生时为 null。 */
  table: string | null
  token: string
}

let siteCache: Promise<Site[]> | undefined

function createTableSites(): Promise<Site[]> {
  siteCache ??= (async () => {
    const texts = await readAll(scannedFiles)
    const sites: Site[] = []
    for (const file of scannedFiles) {
      for (const m of texts.get(file)!.matchAll(CREATE_TABLE)) {
        const token = m[1] ?? ''
        sites.push({
          file,
          table: /^[A-Za-z_][A-Za-z0-9_]*$/u.test(token) ? token : null,
          token,
        })
      }
    }
    return sites
  })()
  return siteCache
}

/**
 * 扫描器**看不见**的建表点：表名由插值产生（Go 的字符串拼接已经由
 * `foldGoStringConcat` 折掉，所以这里只剩真正的运行期生成）。每一处都必须在这里
 * 认领，否则新增一处就没人再问了。`table` 填 null 表示这一族表名运行时才生成。
 */
const DYNAMIC_DECLARATIONS: Array<{ file: string; table: string | null; reason: string }> = [
  {
    file: 'dsh-plugins/storage/src/index.ts',
    table: null,
    reason:
      '表名按 KV unit 描述符运行时生成：u_<unit>_<table>（见 src/schema.ts 的 recordTableName）。' +
      'u_ 前缀族与全仓其它字面量表名无一重合，不与其他服务共表。',
  },
]

/** 表名 → 建表方（生产文件；动态点按上面的认领并入）。 */
let declarationCache: Promise<Map<string, Set<string>>> | undefined

function declarations(): Promise<Map<string, Set<string>>> {
  declarationCache ??= (async () => {
    const map = new Map<string, Set<string>>()
    const add = (table: string, file: string) => {
      const set = map.get(table) ?? new Set<string>()
      set.add(file)
      map.set(table, set)
    }
    for (const site of await createTableSites()) {
      if (site.table !== null) add(site.table, site.file)
    }
    for (const d of DYNAMIC_DECLARATIONS) {
      if (d.table !== null) add(d.table, d.file)
    }
    return map
  })()
  return declarationCache
}

interface DdlSource {
  /** 整段取用（迁移 .sql）或从这些文件里提取 constName 的模板字面量。 */
  files: string[]
  constName?: string | string[]
}

const ddlCache = new Map<string, Promise<string>>()

function ddlOf(src: DdlSource): Promise<string> {
  const key = `${src.files.join(',')}#${JSON.stringify(src.constName ?? '')}`
  let p = ddlCache.get(key)
  if (p === undefined) {
    p = (async () => {
      const texts = await Promise.all(src.files.map(readText))
      if (src.constName === undefined) return texts.join(';\n')

      const names = Array.isArray(src.constName) ? src.constName : [src.constName]
      const body = names.map(name => {
        const match = new RegExp(`const ${name}\\s*=\\s*\`([\\s\\S]*?)\``, 'u').exec(texts.join('\n'))
        expect(match, `${src.files.join(', ')} 里找不到 const ${name} 的模板字面量`).not.toBeNull()
        const literal = match![1]!
        expect(
          literal,
          `${src.files.join(', ')} 的 ${name} 含插值——静态提取不完整，判据会静默变弱`,
        ).not.toContain('${')
        expect(literal, `${name} 里没有建表或升级语句`).toMatch(/(?:CREATE|ALTER) TABLE/u)
        return literal
      }).join(';\n')
      // 解析器自证：取到的必须是真 DDL，不是某个同名的短字符串。
      expect(body, `${src.constName} 里没有 CREATE TABLE`).toContain('CREATE TABLE')
      return body
    })()
    ddlCache.set(key, p)
  }
  return p
}

function tablesIn(ddl: string): string[] {
  return [...ddl.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)/giu)]
    .map((m) => m[1]!)
    .sort()
}

const governanceStore = 'control-plane/governance/internal/store'
const governanceBase = { files: [`${governanceStore}/store.go`], constName: 'DDL' }
const governanceProgress = { files: [`${governanceStore}/task_progress.go`], constName: 'taskProgressDDL' }
const projectEmbeds = [
  { go: 'task_questions.go', sql: 'task_questions.sql' },
  { go: 'runtime_questions.go', sql: 'runtime_questions.sql' },
  { go: 'project_plans.go', sql: 'project_plans.sql' },
  { go: 'project_manager.go', sql: 'project_operations.sql' },
  { go: 'manager_notices.go', sql: 'manager_notices.sql' },
  { go: 'workforce_page.go', sql: 'progress_facts.sql' },
]
const governanceProjects = {
  files: projectEmbeds.map(({ sql }) => `${governanceStore}/${sql}`),
}

/**
 * 共表对：两份 DDL 各建一遍，比较**实际结构**。
 * 比较的表 = 两份 DDL 都建的表的交集（不手抄清单：手抄的那份会与 DDL 脱节）。
 */
const SHAPE_CHECKS: Array<{ label: string; a: DdlSource; b: DdlSource; prerequisites?: DdlSource | DdlSource[] | (() => string) }> = [
  {
    label: '终端在线状态（Go terminal-gateway ↔ 迁移 060）',
    a: { files: [`${MIGRATION_DIR}/060_terminal_presence.sql`] },
    b: { files: ['control-plane/terminal-gateway/internal/presence/pg.go'], constName: 'presenceDDL' },
  },
  {
    label: '资料正文历史版本（Knowledge Provider ↔ 迁移 054）',
    a: { files: [`${MIGRATION_DIR}/054_library_content_versions.sql`] },
    b: { files: ['dsh-plugins/knowledge/src/library-content-store.ts'], constName: 'LIBRARY_CONTENT_DDL' },
    prerequisites: () => {
      // Use the provider's real FK parents without installing vector into one
      // comparison schema and making it unavailable to the other schema.
      const parents = statementsOf(stripComments(knowledgeDdl(3)))
        .filter(sql => /^CREATE TABLE IF NOT EXISTS knowledge_library_(?:folders|files) /u.test(sql))
      expect(parents).toHaveLength(2)
      return parents.join(';\n')
    },
  },
  {
    label: '协作记录与项目记忆（Go governance ↔ 迁移 051）',
    a: { files: [`${MIGRATION_DIR}/051_collaboration_records.sql`] },
    b: { files: ['control-plane/governance/internal/store/collaboration_records.go'], constName: 'collaborationRecordsDDL' },
    prerequisites: { files: ['control-plane/governance/internal/store/store.go'], constName: 'DDL' },
  },
  { label: '跨设备记忆（projects ↔ 迁移 050）', a: {files:[`${MIGRATION_DIR}/050_memory_sync.sql`]}, b: {files:['control-plane/projects/internal/memsync/store.go'],constName:'DDL'} },
  {
    label: '受控仓库快照与发布回执（Go governance ↔ 迁移 040/043）',
    a: { files: [`${MIGRATION_DIR}/040_governance_controlled_repository.sql`, `${MIGRATION_DIR}/043_repository_publication_reconciliation.sql`] },
    b: { files: ['control-plane/governance/internal/store/run_repository.go'], constName: 'runRepositoryDDL' },
    prerequisites: [
      { files: ['control-plane/governance/internal/store/store.go'], constName: 'DDL' },
      { files: ['control-plane/governance/internal/store/run_review.go'], constName: 'runReviewDDL' },
    ],
  },
  {
    label: '冷日志归档退役记录与冻结计划（TS archiver ↔ 迁移 039/042）',
    a: { files: ['dsh-plugins/session-log/src/cold-log.ts'], constName: 'ARCHIVE_DDL' },
    b: { files: [`${MIGRATION_DIR}/039_cold_archive_retirement.sql`, `${MIGRATION_DIR}/042_cold_archive_plans.sql`] },
  },
  {
    label: '任务进度检查点（Go governance ↔ 迁移 033）',
    a: { files: [`${MIGRATION_DIR}/033_task_progress.sql`] },
    b: governanceProgress,
    prerequisites: governanceBase,
  },
  {
    label: '项目计划、巡检、通知与人工和运行时问答（Go governance ↔ 迁移 063/064/067/069/072/073）',
    a: { files: [
      `${MIGRATION_DIR}/063_project_plans.sql`,
      `${MIGRATION_DIR}/064_project_operations.sql`,
      `${MIGRATION_DIR}/067_manager_notices.sql`,
      `${MIGRATION_DIR}/069_progress_facts.sql`,
      `${MIGRATION_DIR}/072_task_questions.sql`,
      `${MIGRATION_DIR}/073_runtime_questions.sql`,
    ] },
    b: governanceProjects,
    prerequisites: [governanceBase, governanceProgress],
  },
  {
    label: '任务调度与投递租约（Go governance ↔ 迁移 065/066/068）',
    a: { files: [`${MIGRATION_DIR}/065_run_scheduling.sql`, `${MIGRATION_DIR}/066_run_delivery_leases.sql`, `${MIGRATION_DIR}/068_governance_delivery.sql`] },
    b: { files: [`${governanceStore}/task_scheduling.go`], constName: ['taskSchedulingDDL', 'runDeliveryDDL', 'deliveryTurnsDDL'] },
    prerequisites: governanceBase,
  },
  {
    label: '存储配额台账（Go ↔ 迁移 031）',
    a: {files:[`${MIGRATION_DIR}/031_storage_ledger.sql`]},
    b: {files:['control-plane/storageledger/ledger.go'],constName:'DDL'},
  },
  {
    label: '存储配额台账（TS ↔ 迁移 031）',
    a: {files:[`${MIGRATION_DIR}/031_storage_ledger.sql`]},
    b: {files:['shared/storage-ledger.ts'],constName:'STORAGE_LEDGER_DDL'},
  },
  {
    label:'受控文本文件审核（Go governance ↔ 迁移 029）',
    a:{files:[`${MIGRATION_DIR}/029_governance_controlled_files.sql`]},
    b:{files:['control-plane/governance/internal/store/run_files.go'],constName:'runFilesDDL'},
    prerequisites:[
      {files:['control-plane/governance/internal/store/store.go'],constName:'DDL'},
      {files:['control-plane/governance/internal/store/run_review.go'],constName:'runReviewDDL'},
    ],
  },
  {
    label: '动态 Session one-use connector receipts（Go connector-gateway ↔ 迁移 030/055）',
    a: { files: [`${MIGRATION_DIR}/030_owned_connector_receipts.sql`, `${MIGRATION_DIR}/055_owned_connector_execution_receipts.sql`] },
    b: { files: ['control-plane/connector-gateway/internal/owned/store.go'], constName: 'DDL' },
  },
  {
    label: '动态 Session attachment receipts（Go session-control ↔ 迁移 028/035/044/045）',
    a: { files: [`${MIGRATION_DIR}/028_session_attachment_receipts.sql`, `${MIGRATION_DIR}/035_session_document_attachments.sql`, `${MIGRATION_DIR}/044_session_attachment_retirement.sql`, `${MIGRATION_DIR}/045_session_attachment_inventory.sql`] },
    b: { files: ['control-plane/session-control/internal/store/session_attachments.go'], constName: 'sessionAttachmentDDL' },
    prerequisites: { files: ['control-plane/session-control/internal/store/session_owners.go'], constName: 'sessionOwnerDDL' },
  },
  {
    label: '远程电脑操作本机批准与回执（Go governance ↔ 迁移 041）',
    a: { files: [`${MIGRATION_DIR}/041_remote_computer_requests.sql`] },
    b: { files: ['control-plane/governance/internal/store/remote_computer.go'], constName: 'remoteComputerDDL' },
    prerequisites: [
      { files: ['control-plane/governance/internal/store/store.go'], constName: 'DDL' },
      { files: ['control-plane/governance/internal/store/bot_authorization.go'], constName: 'botAuthorizationDDL' },
    ],
  },
  {
    label: '动态 Session execution fencing（Go session-control ↔ 迁移 027）',
    a: { files: [`${MIGRATION_DIR}/027_session_execution_leases.sql`] },
    b: { files: ['control-plane/session-control/internal/store/session_execution.go'], constName: 'sessionExecutionDDL' },
    prerequisites: { files: ['control-plane/session-control/internal/store/session_owners.go'], constName: 'sessionOwnerDDL' },
  },
  {
    label: '动态 Session explicit migration receipts（Go session-control ↔ 迁移 038/061）',
    a: { files: [`${MIGRATION_DIR}/038_session_migrations.sql`, `${MIGRATION_DIR}/061_session_migration_rollback.sql`] },
    b: { files: ['control-plane/session-control/internal/store/session_migrations.go'], constName: 'sessionMigrationDDL' },
    prerequisites: [
      { files: ['control-plane/session-control/internal/store/session_owners.go'], constName: 'sessionOwnerDDL' },
      { files: ['control-plane/session-control/internal/store/session_execution.go'], constName: 'sessionExecutionDDL' },
    ],
  },
  {
    label: 'managed content lifecycle（共享事务契约 ↔ 迁移 025/036）',
    a: { files: ['shared/managed-content.ts'], constName: 'MANAGED_CONTENT_DDL' },
    b: { files: [`${MIGRATION_DIR}/025_managed_content_lifecycle.sql`, `${MIGRATION_DIR}/036_managed_task_artifacts.sql`] },
  },
  {
    label: '持久恢复双人审批（Go Governance ↔ 迁移 026）',
    a: { files: [`${MIGRATION_DIR}/026_governance_recovery_workflow.sql`, `${MIGRATION_DIR}/046_recovery_provider_protocol.sql`] },
    b: { files: ['control-plane/governance/internal/store/recovery.go'], constName: 'recoveryDDL' },
  },
  {
    label: '角色动作授权（Go governance ↔ 迁移 021）',
    a: { files: [`${MIGRATION_DIR}/021_governance_role_policies.sql`] },
    b: { files: ['control-plane/governance/internal/store/store.go'], constName: 'rolePolicyDDL' },
    prerequisites: { files: ['control-plane/governance/internal/store/store.go'], constName: 'DDL' },
  },
  {
    label: '单仓和组合交付候选检查策略（Go governance ↔ 迁移 071/075）',
    a: { files: [`${MIGRATION_DIR}/071_candidate_checks.sql`, `${MIGRATION_DIR}/075_candidate_combinations.sql`] },
    b: { files: [`${governanceStore}/candidate_checks.go`], constName: ['candidateChecksDDL', 'candidateCombinationsDDL'] },
  },
  {
    label: 'Thread 异步命令（Go collaborator ↔ 迁移 016/053/070）',
    a: {files: [`${MIGRATION_DIR}/016_collaborator_thread_commands.sql`, `${MIGRATION_DIR}/053_thread_round_cleanup_delegation.sql`, `${MIGRATION_DIR}/070_thread_command_audit.sql`]},
    b: {files: ['control-plane/collaborator/internal/store/thread_commands.go'], constName: 'threadCommandsDDL'},
    prerequisites: {files: ['control-plane/collaborator/internal/store/store.go'], constName: 'DDL'},
  },
  {
    label: '动态 Session owner（Go session-control ↔ 迁移 017）',
    a: {files: [`${MIGRATION_DIR}/017_session_owners.sql`,`${MIGRATION_DIR}/027_session_execution_leases.sql`]},
    b: {files: ['control-plane/session-control/internal/store/session_owners.go'], constName: 'sessionOwnerDDL'},
  },
  {
    label: '异构审核证据（Go governance ↔ 迁移 018）',
    a: {files: [`${MIGRATION_DIR}/018_governance_run_reviews.sql`]},
    b: {files: ['control-plane/governance/internal/store/run_review.go'], constName: 'runReviewDDL'},
    prerequisites: {files: ['control-plane/governance/internal/store/store.go'], constName: 'DDL'},
  },
  {
    label: 'Bot 团队授权（Go governance ↔ 迁移 019）',
    a: {files: [`${MIGRATION_DIR}/019_bot_team_authorization.sql`]},
    b: {files: ['control-plane/governance/internal/store/bot_authorization.go'], constName: 'botAuthorizationDDL'},
    prerequisites: [
      {files: ['control-plane/flows/internal/store/store.go'], constName: 'DDL'},
      {files: ['control-plane/flows/internal/store/bot.go'], constName: 'botDDL'},
    ],
  },
  {
    label: 'Thread 持久轮次（Go collaborator ↔ 迁移 015/053）',
    a: { files: [`${MIGRATION_DIR}/015_collaborator_thread_rounds.sql`, `${MIGRATION_DIR}/053_thread_round_cleanup_delegation.sql`] },
    b: { files: ['control-plane/collaborator/internal/store/store.go'], constName: ['DDL', 'threadRoundCleanupDDL'] },
    prerequisites: [
      { files: ['control-plane/collaborator/internal/store/store.go'], constName: 'DDL' },
      { files: ['control-plane/collaborator/internal/store/thread_commands.go'], constName: 'threadCommandsDDL' },
    ],
  },
  {
    label: '委派持久回执（Go governance ↔ 迁移 012）',
    a: { files: [`${MIGRATION_DIR}/012_governance_delegation_receipts.sql`] },
    b: { files: ['control-plane/governance/internal/store/delegation_receipts.go'], constName: 'delegationReceiptsDDL' },
    prerequisites: { files: ['control-plane/governance/internal/store/store.go'], constName: 'DDL' },
  },
  {
    label: 'Bot 持久回执（Go flows ↔ 迁移 011）',
    a: { files: [`${MIGRATION_DIR}/011_flow_bot_receipts.sql`] },
    b: { files: ['control-plane/flows/internal/store/bot.go'], constName: 'botDDL' },
    prerequisites: { files: ['control-plane/flows/internal/store/store.go'], constName: 'DDL' },
  },
  {
    label: 'subagent 生命周期（shared/subagent-receipts.ts ↔ 迁移 010）',
    a: { files: [`${MIGRATION_DIR}/010_subagent_durable_lifecycle.sql`] },
    b: { files: ['shared/subagent-receipts.ts'], constName: 'DDL' },
  },
  {
    label: 'subagent 生命周期（dsh-plugins/subagent-host/src/durable-start-guard.ts ↔ 迁移 010）',
    a: { files: [`${MIGRATION_DIR}/010_subagent_durable_lifecycle.sql`] },
    b: { files: ['dsh-plugins/subagent-host/src/durable-start-guard.ts'], constName: 'START_GUARD_DDL' },
  },
  {
    label: 'subagent 生命周期（dsh-plugins/subagent-remote/src/placement-recovery.ts ↔ 迁移 010）',
    a: { files: [`${MIGRATION_DIR}/010_subagent_durable_lifecycle.sql`] },
    b: { files: ['dsh-plugins/subagent-remote/src/placement-recovery.ts'], constName: 'PLACEMENT_RECOVERY_DDL' },
  },
  {
    label: 'projects 一族（TS @lumo/project ↔ Go control-plane/projects）',
    a: { files: ['dsh-plugins/project/src/service.ts'], constName: 'PROJECT_DDL' },
    b: { files: ['control-plane/projects/internal/store/store.go'], constName: 'DDL' },
  },
  {
    label: 'collab_space_grants 与审计（Go collaborator ↔ 迁移 002/020/023）',
    a: { files: [`${MIGRATION_DIR}/002_collaborator_realm_grants.sql`, `${MIGRATION_DIR}/020_collaborator_space_grant_management.sql`, `${MIGRATION_DIR}/023_collaborator_space_grant_incarnation.sql`] },
    b: { files: ['control-plane/collaborator/internal/store/store.go'], constName: 'DDL' },
  },
  {
    label: 'session-control（Go 服务 ↔ 迁移 006）',
    a: { files: [`${MIGRATION_DIR}/006_session_control_single_owner.sql`, `${MIGRATION_DIR}/049_session_control_ask_link.sql`] },
    b: { files: ['control-plane/session-control/internal/store/store.go'], constName: 'DDL' },
  },
  {
    label: 'scheduler_queue_fairness（Go 服务 ↔ 迁移 008）',
    a: { files: [`${MIGRATION_DIR}/008_scheduler_assignment_queue.sql`] },
    b: { files: ['control-plane/scheduler/internal/store/store.go'], constName: 'DDL' },
    prerequisites: { files: ['control-plane/scheduler/internal/store/store.go'], constName: 'DDL' },
  },
  {
    label: 'collaborator 写者租约与 WAL（Go 服务 ↔ 迁移 009）',
    a: { files: [`${MIGRATION_DIR}/009_collaborator_document_runtime.sql`] },
    b: { files: ['control-plane/collaborator/internal/store/store.go'], constName: 'DDL' },
    prerequisites: { files: ['control-plane/collaborator/internal/store/store.go'], constName: 'DDL' },
  },
]

SHAPE_CHECKS.push(
  { label: '会话控制者授权（Go session-control ↔ 迁移 062）', a: { files: [MIGRATION_DIR + '/062_session_controller_acl.sql'] }, b: { files: ['control-plane/session-control/internal/store/session_owners.go'], constName: 'sessionControllerDDL' } },
  { label: '会话控制者授权（TS control ↔ 迁移 062）', a: { files: [MIGRATION_DIR + '/062_session_controller_acl.sql'] }, b: { files: ['dsh-plugins/control/src/pg-control.ts'], constName: 'CONTROL_DDL' } },
)
SHAPE_CHECKS.push({
  label: '代码审阅评论与处理历史（TS session-log ↔ 迁移 058）',
  a: { files: [MIGRATION_DIR + '/058_diff_comment_states.sql'] },
  b: { files: ['dsh-plugins/session-log/src/pg-diff-comments.ts'], constName: 'DIFF_COMMENTS_DDL' },
})

const sharedCache = new Map<string, Promise<string[]>>()

function sharedTablesOf(check: (typeof SHAPE_CHECKS)[number]): Promise<string[]> {
  let p = sharedCache.get(check.label)
  if (p === undefined) {
    p = (async () => {
      const inA = new Set(tablesIn(await ddlOf(check.a)))
      const shared = tablesIn(await ddlOf(check.b)).filter((t) => inA.has(t))
      expect(shared, `${check.label}：两份 DDL 没有共同建的表——这对共表是不是已经拆开了？`).not.toEqual([])
      return shared
    })()
    sharedCache.set(check.label, p)
  }
  return p
}

let sharedTablesCache: Promise<string[]> | undefined

function sharedTables(): Promise<string[]> {
  sharedTablesCache ??= Promise.all(SHAPE_CHECKS.map(sharedTablesOf)).then((lists) => lists.flat())
  return sharedTablesCache
}

/**
 * 共表但没有结构断言的，理由必须写出来。写不出理由的共表本身就是缺陷。
 */
const SHARED_WITHOUT_SHAPE_CHECK: Record<string, string> = {
  usage_ledger:
    '两侧都不是手写列清单：TS 直接 import shared/manifests/usage-ledger.schema.json，' +
    'Go 在 control-plane/usage-ledger/internal/manifest 里 embed 同一份的副本。' +
    '漂移由两道既有锁看守——Go 的 manifest_test.go 与原件逐字节双向比对，' +
    'TS 的 dsh-plugins/metering/__tests__/outbox.spec.ts 锁 20 列基线。' +
    '这里不加结构断言的原因是 Go 侧 DDL 由清单在**运行期**生成（manifest.LedgerDDL），' +
    '静态取不到；而在 TS 里把 Go 的生成规则重写一遍，等于用手抄的判据去测另一份手抄的判据。',
  lumo_service_heartbeats:
    '服务侧 DDL 由 Go 常量拼装而成（SchemaSQL = CreateTableSQL + ";" + UpgradeSQL），' +
    '折掉字符串拼接后能看见「建了哪张表」和「抄了哪几条 ALTER」，但取不到一段可直接执行' +
    '的完整 DDL——CreateTableSQL 与 UpgradeSQL 本身是非字符串常量，折不动。' +
    '收敛性有断言（迁移 004 的三条 ALTER 必须在 heartbeat.go 里逐条出现），' +
    '缺的只是「建完再内省一遍」这一步。',
}

const DSN = process.env['LUMO_TEST_PG_DSN']
const live = DSN ? it : it.skip
const dsnState = DSN ? '已设置' : '未设置 → 跳过，非通过'

/**
 * 先把 619 个文件读进来。本机一次扫描约 5 秒（见文件头），正好卡在 vitest 默认的
 * 5 秒超时上——于是同一条用例会「有时红有时绿」。预热一次并给足预算，各用例本身
 * 就都只剩毫秒级。
 */
beforeAll(async () => {
  await declarations()
}, 120_000)

describe('建表方归属（常跑，不依赖 DSN）', () => {
  it('扫描器自证：至少扫到几十张表，不是解析器坏了', async () => {
    const sites = await createTableSites()
    expect(
      sites.filter((s) => s.table !== null).length,
      '一个字面量表名都没扫到——是解析器失效了，不是仓库里没有 DDL',
    ).toBeGreaterThan(50)
  })

  it('同一张表不得有两个建表方，除非它在共表清单里', async () => {
    const allowed = new Set([...await sharedTables(), ...Object.keys(SHARED_WITHOUT_SHAPE_CHECK)])
    const offenders = [...await declarations()]
      .filter(([table, files]) => files.size > 1 && !allowed.has(table))
      .map(([table, files]) => `${table} ← ${[...files].sort().join(' + ')}`)
    expect(
      offenders,
      '同一张表被两个实现各自 CREATE TABLE IF NOT EXISTS：先到先得，后到者静默拿到一张' +
        '自己不认识的表。要么把它并进共表清单（并在 SHAPE_CHECKS 或 ' +
        'SHARED_WITHOUT_SHAPE_CHECK 里表态），要么让唯一写入方独占建表。',
    ).toEqual([])
  })

  it('共表清单不得过期：每个名字都得真的被两个建表方声明', async () => {
    const decls = await declarations()
    const allowed = [...await sharedTables(), ...Object.keys(SHARED_WITHOUT_SHAPE_CHECK)]
    const stale = allowed.filter((table) => (decls.get(table)?.size ?? 0) < 2)
    expect(
      stale,
      '这些表已经不再被两个建表方声明了，却还留在共表清单里——清单在撒谎。' +
        '把它们从 SHAPE_CHECKS / SHARED_WITHOUT_SHAPE_CHECK 里删掉。',
    ).toEqual([])
  })

  it('同一张表不得既有结构断言、又写着「不检查」的理由', async () => {
    const checked = new Set(await sharedTables())
    const overlap = Object.keys(SHARED_WITHOUT_SHAPE_CHECK).filter((t) => checked.has(t))
    expect(overlap, '两处会各自漂移，只留一处').toEqual([])
  })

  it('动态建表点必须逐个认领，且认领的表名确实在源文件里', async () => {
    const found = (await createTableSites()).filter((s) => s.table === null).map((s) => s.file)
    expect(
      [...new Set(found)].sort(),
      '扫描器看不见的建表点变了。新增一处要在这里认领（并想清楚它是否与别处共表），' +
        '删掉一处要把对应条目删掉。',
    ).toEqual([...DYNAMIC_DECLARATIONS.map((d) => d.file)].sort())

    for (const d of DYNAMIC_DECLARATIONS) {
      if (d.table === null) continue
      expect(
        await readText(d.file),
        `${d.file} 里已经没有 ${d.table} 了——认领条目过期，归属检查会漏掉这张表`,
      ).toContain(d.table)
    }
  })
})

/**
 * 第二条仓库级契约：**调度器的表只有调度器自己写；调度器之外的直写必须逐条认领。**
 *
 * 为什么需要它：建表方唯一并不等于写入方唯一。governance 的设备通道与 subagent-host 的
 * 受治理执行都**直接 UPDATE 调度器的表**——认领派发 outbox、把任务从 PLACED 推到
 * RUNNING、结算终态——并且与各自的行在同一事务内提交。这是有记录的设计（同库是前提，
 * 见 `docs/implementation-status.md` 的「governance 直写调度器表」一节），不是疏漏；但它
 * 意味着调度器的状态机在调度器之外还有两份手写的实现，而这两份在各自的测试里都对着
 * **手抄的最小 scheduler 表**跑，从没见过调度器的真实 DDL。
 *
 * 这份清单因此有两个读者：
 *   - 改调度器的人：动这三张表的列、状态名或「状态跃迁必须同时做什么」之前，清单里的
 *     每一处都要看一遍——它们不会随调度器的测试一起变红；
 *   - 想再加一条直写的人：这里会拦下来。先问能不能走调度器的接口
 *     （`POST /v1/tasks/{id}/result`、`POST /v1/reconcile`），不能再认领，并写明理由。
 *
 * 没有断言的地方（写出来，免得被读成「已覆盖」）：
 *   - **只读联查不在清单里**（`JOIN scheduler_tasks …`）。读不会写坏调度器的状态，但同样
 *     依赖列名；调度器改列名时仍要全仓检索；
 *   - **语句本身对不对不在这里判**：这里只数「谁在写哪张表、写了几处」，不验证这些语句
 *     在调度器的真实表结构上能不能跑；
 *   - 反方向（调度器读插件的 `lumo_governed_executions`）不在范围内；
 *   - 只扫生产的 Go / TS / SQL。运维脚本（deploy 下的 .py / .sh）目前只读这些表。
 */
const SCHEDULER_ROOT = 'control-plane/scheduler/'

const EXTERNAL_SCHEDULER_WRITES: Record<string, { writes: Record<string, number>; reason: string }> = {
  'control-plane/governance/internal/store/devices.go': {
    writes: {
      'UPDATE scheduler_control_commands': 1,
      'UPDATE scheduler_dispatch_outbox': 3,
      'UPDATE scheduler_task_attempts': 2,
      'UPDATE scheduler_tasks': 2,
    },
    reason:
      '设备通道把调度器的派发 outbox 桥成设备命令：认领时置 delivered_at（dispatchDeviceTask）、' +
      '命令中断或过期后重开同一行（interruptDeviceCommands / dispatchDeviceTask）、设备接受或拒绝时' +
      '把任务与 attempt 从 PLACED 推到 RUNNING / FAILED（CompleteDeviceCommand）。每一处都与 ' +
      'governance 自己的命令行、run 行在同一事务内提交——这正是它没有走 HTTP 的原因。',
  },
  'control-plane/governance/internal/store/task_results.go': {
    writes: {
      'UPDATE scheduler_task_attempts': 1,
      'UPDATE scheduler_tasks': 1,
    },
    reason:
      '设备最终回执必须与 governance 的结果、run、任务终态原子提交，HTTP 调用无法加入这笔事务。' +
      '按 task/run/attempt/node/worker 精确匹配并锁定当前 Scheduler 行；失配整体回滚，旧回执不能释放新 attempt 容量。' +
      '只补齐既有 devices.go 认领路径的终态结算，真实 PG 回归覆盖容量释放、重复回执及旧 attempt。',
  },
  'dsh-plugins/subagent-host/src/governed-dispatch.ts': {
    writes: {
      'UPDATE scheduler_dispatch_outbox': 1,
      'UPDATE scheduler_task_attempts': 2,
      'UPDATE scheduler_tasks': 2,
    },
    reason:
      '受治理执行（Agent 路径）：take() 在写准入回执的同一事务内认领 outbox 并把任务置 ' +
      'RUNNING / CANCELLING；settle() 在结果送达 governance 之后结算调度器的任务与 attempt、' +
      '释放槽位。',
  },
}

type WriteCounts = Record<string, Record<string, number>>

/**
 * 调度器独占的表：每一个非迁移建表方都在调度器模块里。
 *
 * 从建表扫描推导，不手抄——手抄的表清单会在调度器加表的那一刻过期，而且过期的方向是
 * 「新表没人看」。
 */
async function schedulerOwnedTables(): Promise<Set<string>> {
  const owned = new Set<string>()
  for (const [table, files] of await declarations()) {
    const services = [...files].filter((file) => !file.startsWith(`${MIGRATION_DIR}/`))
    if (services.length > 0 && services.every((file) => file.startsWith(SCHEDULER_ROOT))) owned.add(table)
  }
  return owned
}

/**
 * 写语句的目标表。`ON CONFLICT … DO UPDATE SET`、`FOR UPDATE OF / SKIP LOCKED` 也会命中，
 * 但取到的「表名」是 SET / OF / SKIP，过不了「调度器独占」那道筛，所以不必在这里排除。
 */
const WRITE_TARGET = /\b(UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+(?:ONLY\s+)?(?:[A-Za-z_][A-Za-z0-9_]*\.)?"?([A-Za-z_][A-Za-z0-9_]*)/giu

/** 目标表不是字面量的写语句：`${…}` 插值、`%s` 占位、或引号后紧跟 `+` 的字符串拼接。 */
const DYNAMIC_WRITE_TARGET = /\b(?:UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+(?:ONLY\s+)?"?(?:\$\{|%[sv]|["'`]\s*\+)/iu

/** 各文件里以调度器独占表为目标的写语句计数；`include` 决定扫哪些文件。 */
async function schedulerTableWrites(include: (file: string) => boolean): Promise<WriteCounts> {
  const owned = await schedulerOwnedTables()
  const files = scannedFiles.filter(include)
  const texts = await readAll(files)
  const out: WriteCounts = {}
  for (const file of files) {
    for (const m of texts.get(file)!.matchAll(WRITE_TARGET)) {
      const table = m[2]!
      if (!owned.has(table)) continue
      const statement = `${m[1]!.replace(/\s+/gu, ' ').toUpperCase()} ${table}`
      const counts = (out[file] ??= {})
      counts[statement] = (counts[statement] ?? 0) + 1
    }
  }
  return out
}

/** 既提到调度器独占表、又有「表名不是字面量」的写语句的文件。 */
async function dynamicWritersMentioningSchedulerTables(include: (file: string) => boolean): Promise<string[]> {
  const owned = [...await schedulerOwnedTables()]
  const files = scannedFiles.filter(include)
  const texts = await readAll(files)
  return files.filter((file) => {
    const text = texts.get(file)!
    return DYNAMIC_WRITE_TARGET.test(text) && owned.some((table) => new RegExp(`\\b${table}\\b`, 'u').test(text))
  })
}

const outsideScheduler = (file: string): boolean =>
  !file.startsWith(SCHEDULER_ROOT) && !file.startsWith(`${MIGRATION_DIR}/`)

describe('调度器表的写入方归属（常跑，不依赖 DSN）', () => {
  it('调度器独占的表是从建表扫描里推导出来的，且确实包含被外部写入的那三张', async () => {
    const owned = await schedulerOwnedTables()
    expect(
      [...owned].sort(),
      '推导不出调度器的表——是建表扫描或归属规则坏了。此时下面的写入方检查会因为「没有表可查」而空过',
    ).toEqual(expect.arrayContaining(['scheduler_dispatch_outbox', 'scheduler_task_attempts', 'scheduler_tasks']))
    expect(owned.size, '调度器至少有任务、attempt、派发、控制命令、节点、租约等表').toBeGreaterThanOrEqual(8)
  })

  it('扫描器自证：调度器自己对这些表的写入看得见', async () => {
    const own = await schedulerTableWrites((file) => file.startsWith(SCHEDULER_ROOT))
    const store = own['control-plane/scheduler/internal/store/store.go'] ?? {}
    expect(
      store['UPDATE scheduler_tasks'] ?? 0,
      'store.go 里一条 UPDATE scheduler_tasks 都没扫到——是写语句的识别规则失效了，不是调度器不写自己的表',
    ).toBeGreaterThanOrEqual(5)
    expect(
      (own['control-plane/scheduler/internal/dispatch/dispatch.go'] ?? {})['INSERT INTO scheduler_dispatch_outbox'] ?? 0,
      '关键字与表名之间隔着换行缩进的写法（dispatch.go 的派发入库）必须认得出来',
    ).toBeGreaterThanOrEqual(1)
  })

  it('调度器之外直接写调度器表的语句，必须与认领清单逐条一致', async () => {
    const claimed: WriteCounts = Object.fromEntries(
      Object.entries(EXTERNAL_SCHEDULER_WRITES).map(([file, entry]) => [file, entry.writes]),
    )
    expect(
      await schedulerTableWrites(outsideScheduler),
      '调度器之外写调度器表的地方变了。新增一处：先看能不能走调度器的接口（它的状态机——' +
        '终态要同时确认派发与控制命令、状态写入要刷新 updated_at——不会替你在这里生效）；' +
        '确实要直写，就在 EXTERNAL_SCHEDULER_WRITES 里认领并写明理由。删掉一处：把对应条目一并删掉。',
    ).toEqual(claimed)
  })

  it('不得用插值出来的表名绕开上面的扫描', async () => {
    expect(
      await dynamicWritersMentioningSchedulerTables(outsideScheduler),
      '这些文件既提到了调度器的表名，又有目标表不是字面量的写语句（${…} / %s / 字符串拼接）。' +
        '扫描器看不见那条语句写的是哪张表——把表名写成字面量，让它进得了认领清单。',
    ).toEqual([])
  })
})

function migrationFiles(): string[] {
  return readdirSync(join(platformRoot, MIGRATION_DIR))
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => `${MIGRATION_DIR}/${f}`)
}

function statementsOf(sql: string): string[] {
  // 分号只在引号之外结束语句；DO 的 dollar quote 内部是一整段 PL/pgSQL。
  const statements: string[] = []
  let start = 0
  for (const token of sql.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*|)\$[\s\S]*?\$\1\$|'(?:''|[^'])*'|"(?:""|[^"])*"|;/gu)) {
    if (token[0] !== ';') continue
    statements.push(sql.slice(start, token.index))
    start = token.index + 1
  }
  statements.push(sql.slice(start))
  return statements.map((s) => s.replace(/\s+/gu, ' ').trim()).filter((s) => s !== '')
}

function targetTables(stmt: string, siblings: string[] = []): string[] {
  // This independent cursor sequence is created by every memory_sync_items owner.
  if (stmt === 'CREATE SEQUENCE IF NOT EXISTS memory_sync_seq') return ['memory_sync_items']
  if (/^(?:DO\s+\$|CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|TRIGGER)\b)/iu.test(stmt)) {
    const mutations = [...stmt.matchAll(/\b(?:ALTER\s+TABLE(?:\s+IF\s+EXISTS)?|UPDATE(?!\s+(?:OF|ON|SET)\b)|INSERT\s+INTO|DELETE\s+FROM)\s+([A-Za-z_][A-Za-z0-9_]*)/giu)].map((m) => m[1]!)
    const triggers = [...stmt.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\s+\S+[\s\S]*?\bON\s+([A-Za-z_][A-Za-z0-9_]*)/giu)].map((m) => m[1]!)
    const indexes = [...stmt.matchAll(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?\S+\s+ON\s+([A-Za-z_][A-Za-z0-9_]*)/giu)].map((m) => m[1]!)
    // A BEFORE trigger can update NEW in place without issuing a DML
    // statement. Resolve its owning table through the trigger declaration.
    const triggerFunction = /^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+(\w+)\s*\(\s*\)\s+RETURNS\s+trigger\b/iu.exec(stmt)?.[1]
    if (triggerFunction) {
      for (const sibling of siblings) {
        const binding = /^CREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\s+\S+[\s\S]*?\bON\s+(\w+)\b[\s\S]*?\bEXECUTE\s+FUNCTION\s+(\w+)\s*\(/iu.exec(sibling)
        if (binding && binding[2]!.toLowerCase() === triggerFunction.toLowerCase()) triggers.push(binding[1]!)
      }
    }
    return [...new Set([...mutations, ...triggers, ...indexes])]
  }
  const mutation = /^(?:ALTER\s+TABLE(?:\s+IF\s+EXISTS)?|UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+([A-Za-z_][A-Za-z0-9_]*)/iu.exec(stmt)
  if (mutation) return [mutation[1]!]
  const on = /\bON\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/iu.exec(stmt)
  return on ? [on[1]!] : []
}

/** A later DROP + ADD of the same named CHECK replaces its historical vocabulary.
 * Requiring a startup to reapply the old CHECK rejects rows added by the newer
 * version. Keep migration history intact and require the final replacement.
 */
function currentMigrationStatements<T extends { file: string; stmt: string }>(entries: T[]) {
  const directCheckKey = (stmt: string) => /^ALTER TABLE ([A-Za-z_][A-Za-z0-9_]*) ADD CONSTRAINT ([A-Za-z_][A-Za-z0-9_]*) CHECK\s*\(/iu.exec(stmt)?.slice(1).map(s => s.toLowerCase()).join('.')
  const checkKey = (stmt: string) => {
    const direct = directCheckKey(stmt)
    if (direct) return direct
    // Historical 029 conditionally added its CHECK in a single-purpose DO.
    // Only this exact wrapper can be superseded: a DO containing other writes
    // must still be present in every startup that declares its target tables.
    const conditional = /^DO \$\$ BEGIN IF NOT EXISTS\(SELECT 1 FROM pg_constraint WHERE conname='([A-Za-z_][A-Za-z0-9_]*)' AND conrelid='([A-Za-z_][A-Za-z0-9_]*)'::regclass\) THEN (ALTER TABLE [^;]+); END IF; END \$\$$/iu.exec(stmt)
    if (!conditional) return undefined
    const inner = directCheckKey(conditional[3]!)
    return inner === `${conditional[2]}.${conditional[1]}`.toLowerCase() ? inner : undefined
  }
  const replacements = new Map<string, number>()
  entries.forEach(({ stmt }, index) => {
    const key = checkKey(stmt)
    if (!key || index === 0) return
    const drop = /^ALTER TABLE ([A-Za-z_][A-Za-z0-9_]*) DROP CONSTRAINT IF EXISTS ([A-Za-z_][A-Za-z0-9_]*)$/iu.exec(entries[index - 1]!.stmt)
    if (drop?.slice(1).map(s => s.toLowerCase()).join('.') === key) replacements.set(key, index)
  })
  return entries.filter(({ stmt }, index) => {
    const key = checkKey(stmt)
    return !key || (replacements.get(key) ?? index) <= index
  })
}

const flatCache = new Map<string, Promise<string>>()

// initTaskCollaborationSchema 在同一事务中执行这些嵌入的 SQL。后续文件给先建的表
// 补索引、触发器，因此检查这组建表方时也要查它们的启动 SQL，不能扫描整个包。
const projectSchemaOwners = new Set([...governanceBase.files, ...governanceProgress.files, ...governanceProjects.files])

function flattenedSource(rel: string): Promise<string> {
  let p = flatCache.get(rel)
  if (p === undefined) {
    const files = projectSchemaOwners.has(rel) ? new Set([rel, ...governanceProjects.files]) : [rel]
    p = Promise.all([...files].map(readText)).then(parts => parts.join('; ').replace(/\s+/gu, ' '))
    flatCache.set(rel, p)
  }
  return p
}

describe('迁移 ↔ 服务 DDL 收敛（常跑，不依赖 DSN）', () => {
  it('项目 SQL 必须由 governance 嵌入并按结构比对的顺序执行', async () => {
    const store = await readText(`${governanceStore}/store.go`)
    expect(store).toContain('initTaskCollaborationSchema(ctx, tx)')
    const source = await readText(`${governanceStore}/collaboration_records.go`)
    const startup = /^func initTaskCollaborationSchema\b[\s\S]*?^\}/mu.exec(source)?.[0] ?? ''
    expect(startup).toContain('tx.Exec(ctx, schema.ddl)')
    const steps = [...startup.matchAll(/\{\s*"[^"]+",\s*(\w+DDL)\s*\}/gu)].map(match => match[1]!)
    const embedded = await Promise.all(projectEmbeds.map(async ({ go, sql }) => {
      // readText 会剥掉 go:embed 指令。
      const source = await readFile(join(platformRoot, governanceStore, go), 'utf8')
      const declaration = /^\/\/go:embed (\S+)\s+var (\w+) string$/mu.exec(source)
      expect(declaration?.[1], go).toBe(sql)
      return declaration![2]!
    }))
    expect(steps.filter(name => embedded.includes(name))).toEqual(embedded)
  })

  it('仅由同表同名的后续 DROP + ADD CHECK 替换历史约束，不改写已发布迁移', () => {
    const entry = (stmt: string) => ({ file: 'fixture.sql', stmt })
    const old = entry("ALTER TABLE audit ADD CONSTRAINT events CHECK (event IN ('old'))")
    const drop = entry('ALTER TABLE audit DROP CONSTRAINT IF EXISTS events')
    const next = entry("ALTER TABLE audit ADD CONSTRAINT events CHECK (event IN ('old','new'))")
    expect(currentMigrationStatements([old, drop, next])).toEqual([drop, next])
    expect(currentMigrationStatements([old, next])).toEqual([old, next])
    expect(currentMigrationStatements([old, entry('ALTER TABLE other DROP CONSTRAINT IF EXISTS events'), next])).toHaveLength(3)
    expect(currentMigrationStatements([old, entry('ALTER TABLE audit DROP CONSTRAINT IF EXISTS unrelated'), next])).toHaveLength(3)
    const unique = entry('ALTER TABLE audit ADD CONSTRAINT events UNIQUE (event)')
    expect(currentMigrationStatements([unique, drop, next])).toEqual([unique, drop, next])
    const conditional = entry("DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='events' AND conrelid='audit'::regclass) THEN ALTER TABLE audit ADD CONSTRAINT events CHECK (event IN ('old')); END IF; END $$")
    expect(currentMigrationStatements([conditional, drop, next])).toEqual([drop, next])
    expect(currentMigrationStatements([conditional, next])).toEqual([conditional, next])
    const withWrite = entry(conditional.stmt.replace('END $$', "UPDATE audit SET event='old'; END $$"))
    expect(currentMigrationStatements([withWrite, drop, next])).toEqual([withWrite, drop, next])
    const mismatched = entry(conditional.stmt.replace("conrelid='audit'", "conrelid='other'"))
    expect(currentMigrationStatements([mismatched, drop, next])).toEqual([mismatched, drop, next])
  })
  it('保留带内部语句和引号分号的 DO 块，并检查每一张写入表', () => {
    const block = "DO $upgrade$ BEGIN UPDATE state SET reason = 'operator''s; reason'; UPDATE audit SET outcome = 'applied'; END $upgrade$"
    expect(statementsOf(`${block}; ALTER TABLE audit DROP COLUMN IF EXISTS legacy;`)).toEqual([
      block, 'ALTER TABLE audit DROP COLUMN IF EXISTS legacy',
    ])
    expect(targetTables('ALTER TABLE IF EXISTS state ADD COLUMN IF NOT EXISTS flag BOOLEAN')).toEqual(['state'])
    expect(targetTables("DO $$ BEGIN IF to_regclass('state') IS NOT NULL THEN CREATE INDEX IF NOT EXISTS ix ON state (flag); CREATE UNIQUE INDEX iy ON audit (id); END IF; END $$")).toEqual(['state', 'audit'])
    expect(targetTables(block)).toEqual(['state', 'audit'])
    expect(targetTables('UPDATE scheduler_tasks t SET assigned_cluster_id=n.cluster_id FROM scheduler_nodes n')).toEqual(['scheduler_tasks'])
    expect(targetTables("DO $claims$ BEGIN INSERT INTO claims VALUES(1); CREATE OR REPLACE TRIGGER remember AFTER INSERT OR UPDATE OF realm,space_id ON spaces FOR EACH ROW EXECUTE FUNCTION record_claim(); END $claims$")).toEqual(['claims', 'spaces'])
    expect(targetTables('CREATE OR REPLACE TRIGGER remember AFTER INSERT ON runs FOR EACH ROW EXECUTE FUNCTION record_run()')).toEqual(['runs'])
    expect(targetTables('CREATE FUNCTION project_head() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN SELECT now() INTO NEW.ts; RETURN NEW; END $$', [
      'CREATE TRIGGER head_ts BEFORE INSERT OR UPDATE OF run_id ON heads FOR EACH ROW EXECUTE FUNCTION project_head()',
      'CREATE TRIGGER unrelated BEFORE INSERT ON audit FOR EACH ROW EXECUTE FUNCTION write_audit()',
    ])).toEqual(['heads'])
    expect(targetTables('CREATE OR REPLACE FUNCTION record_run() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO heads VALUES(1) ON CONFLICT(id) DO UPDATE SET rev=1; UPDATE audit SET rev=1; RETURN NEW; END $$')).toEqual(['heads', 'audit'])
  })

  /**
   * 004 的注释承诺「服务侧 DDL 执行同样的语句，从不跑 migrate.sh 的 Compose 部署
   * 收敛到同一形状」。这条用例就是那个承诺的判据。
   *
   * 候选建表方**排除迁移文件自己**——否则「迁移里有这条语句」会让断言自证成立。
   * 要求是**该表每一个非迁移建表方**都有，因为共表的每个写入方都得自己收敛。
   */
  it('迁移里的每条非建表语句，都必须出现在该表每一个非迁移建表方的 DDL 里', async () => {
    const decls = await declarations()
    const checked: string[] = []
    const missing: string[] = []

    const entries = (await Promise.all(migrationFiles().map(async file => {
      const siblings = statementsOf(await readText(file))
      return siblings.map(stmt => ({ file, stmt, siblings }))
    }))).flat()
    for (const { file, stmt, siblings } of currentMigrationStatements(entries)) {
      if (/^CREATE\s+TABLE/iu.test(stmt)) continue

      const tables = targetTables(stmt, siblings)
      if (tables.length === 0) {
        missing.push(`${file}: 认不出目标表 → ${stmt}`)
        continue
      }
      for (const table of tables) {
        const declarers = [...(decls.get(table) ?? [])].filter((f) => !f.startsWith(`${MIGRATION_DIR}/`))
        if (declarers.length === 0) {
          missing.push(`${file}: ${table} 没有任何非迁移建表方 → ${stmt}`)
          continue
        }
        checked.push(`${file} → ${table}`)
        for (const declarer of declarers) {
          if (!(await flattenedSource(declarer)).includes(stmt)) {
            missing.push(`${file}: ${declarer} 里找不到 → ${stmt}`)
          }
        }
      }
    }

    expect(
      checked.length,
      '一条非建表语句都没查到——是解析器失效了，不是迁移里没有 ALTER',
    ).toBeGreaterThan(0)
    expect(
      missing,
      '没有任何 Compose 文件跑 deploy/migrate.sh，所以只走服务自带 DDL 的部署**永远**' +
        '看不到这些语句。要么把语句逐字抄进服务 DDL，要么把它从迁移里删掉。',
    ).toEqual([])
  })

  it('扫描到的迁移文件数 == 磁盘上的 .sql 数（防漏读）', () => {
    const onDisk = readdirSync(join(platformRoot, MIGRATION_DIR)).filter((f) => f.endsWith('.sql'))
    expect(migrationFiles()).toHaveLength(onDisk.length)
    expect(migrationFiles().length).toBeGreaterThan(0)
  })
})

interface Shape {
  columns: unknown[]
  unique: unknown[]
  foreignKeys: unknown[]
}

async function shapeOf(client: PgClient, table: string): Promise<Shape> {
  const columns = await client.query(
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1
      ORDER BY ordinal_position`,
    [table],
  )
  expect(columns.rows.length, `${table} 没被建出来——结构比较会空过`).toBeGreaterThan(0)

  const unique = await client.query(
    `SELECT c.relname AS name, array_agg(a.attname::text ORDER BY a.attname) AS columns
       FROM pg_index x
       JOIN pg_class c ON c.oid = x.indexrelid
       JOIN pg_class t ON t.oid = x.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY (x.indkey)
      WHERE n.nspname = current_schema() AND t.relname = $1 AND x.indisunique
      GROUP BY c.relname
      ORDER BY c.relname`,
    [table],
  )
  const foreignKeys = await client.query(
    `SELECT c.conname AS name, pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = current_schema() AND t.relname = $1 AND c.contype = 'f'
      ORDER BY c.conname`,
    [table],
  )
  return { columns: columns.rows, unique: unique.rows, foreignKeys: foreignKeys.rows }
}

async function shapeUnderDdl(ddl: string, tables: string[], schema: string, prerequisites?: string): Promise<Record<string, Shape>> {
  const client = new pg.Client({ connectionString: await schemaDsn(DSN!, schema) })
  await client.connect()
  try {
    // 上一次运行留下的表要先清掉：schemaDsn 按设计不 DROP schema。
    await client.query(`DROP TABLE IF EXISTS ${tables.map((t) => `"${t}"`).join(', ')} CASCADE`)
    if (prerequisites) {
      // Foreign-key/ALTER prerequisites are created first, then the tables being
      // compared are removed. They must actually be recreated by the tested DDL.
      await client.query(prerequisites)
      await client.query(`DROP TABLE IF EXISTS ${tables.map((t) => `"${t}"`).join(', ')} CASCADE`)
    }
    await client.query(ddl)
    const out: Record<string, Shape> = {}
    for (const table of tables) out[table] = await shapeOf(client, table)
    return out
  } finally {
    await client.end()
  }
}

describe(`共表结构一致（需 LUMO_TEST_PG_DSN，当前${dsnState}）`, () => {
  live('角色策略升级同时收敛角色元数据与权限表（迁移 021 ↔ 服务启动）', async () => {
    const base = await ddlOf({ files: ['control-plane/governance/internal/store/store.go'], constName: 'DDL' })
    const migration = await ddlOf({ files: [`${MIGRATION_DIR}/021_governance_role_policies.sql`] })
    const runtime = await ddlOf({ files: ['control-plane/governance/internal/store/store.go'], constName: 'rolePolicyDDL' })
    const tables = ['governance_role_permissions', 'governance_roles']
    const a = await shapeUnderDdl(`${base};\n${migration}`, tables, 'ddlshape_role_policy_migration')
    const b = await shapeUnderDdl(`${base};\n${runtime}`, tables, 'ddlshape_role_policy_runtime')
    expect(a).toEqual(b)
    expect(a.governance_roles?.columns).toEqual(expect.arrayContaining([expect.objectContaining({ column_name: 'permission_revision' }), expect.objectContaining({ column_name: 'parent_role_id' })]))
    expect(a.governance_roles?.foreignKeys).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'governance_roles_parent_fkey' })]))
  })
  for (const [index, check] of SHAPE_CHECKS.entries()) {
    live(`${check.label}：两份 DDL 建出的结构逐项相同`, async () => {
      const tables = await sharedTablesOf(check)
      const prerequisites = typeof check.prerequisites === 'function'
        ? check.prerequisites()
        : check.prerequisites ? (await Promise.all((Array.isArray(check.prerequisites) ? check.prerequisites : [check.prerequisites]).map(ddlOf))).join(';\n') : undefined
      const a = await shapeUnderDdl(await ddlOf(check.a), tables, `ddlshape_a_${index}`, prerequisites)
      const b = await shapeUnderDdl(await ddlOf(check.b), tables, `ddlshape_b_${index}`, prerequisites)
      for (const table of tables) {
        expect(
          a[table],
          `${table}：${check.a.files.join(', ')} 与 ${check.b.files.join(', ')} 建出的结构不同。` +
            `两者同库、同时在线，谁先启动谁赢——差异会静默生效。`,
        ).toEqual(b[table])
      }
    })
  }
})
