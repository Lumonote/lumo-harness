# 企业身份源、目录同步与桌面原生登录

本次 F16/F21 在现有 Governance 用户、角色、会话和 OIDC 身份表上扩展。新登录不会另建权限真相；SCIM 更新后的用户状态、部门、角色及撤权仍由治理查询决定。实现、自动化验证和真实环境验收分别记录，本文不代表真实企业 IdP 或各操作系统已验收。

## 租户身份源配置

Governance 启动时读取 `LUMO_AUTH_IDENTITY_PROVIDERS`，值为 JSON 数组。每个 realm 只能配置一个 IdP；既有单身份源环境配置继续支持，但不可与数组重复 realm。

```json
[
  {
    "realm": "team-a",
    "issuer": "https://idp-a.example",
    "client_id": "lumo-a",
    "client_secret_env": "TEAM_A_OIDC_SECRET",
    "redirect_url": "https://a.lumo.example/auth/oidc/callback",
    "allow_signup": false,
    "scim_token_env": "TEAM_A_SCIM_TOKEN",
    "group_roles": { "directory-group-external-id": ["analyst"] }
  },
  {
    "realm": "team-b",
    "issuer": "https://idp-b.example",
    "client_id": "lumo-b",
    "client_secret_env": "TEAM_B_OIDC_SECRET",
    "redirect_url": "https://b.lumo.example/auth/oidc/callback",
    "allow_signup": false
  }
]
```

示例只包含环境变量名称，没有秘密。SCIM token 至少 32 字节，由现有环境秘密注入。各公共 BFF 的 realm 和公开 origin 固定配置；浏览器或 SCIM 客户端不能用请求头选择其他租户。公网回调和 IdP 端点须为 HTTPS；`allow_loopback_http` 只用于显式启用的回环开发环境。

OIDC 保持 discovery issuer、签名、audience、nonce、PKCE、state/browser cookie 及完整配置指纹校验。同 subject 在不同 realm/issuer 中是不同身份。移除 realm 身份源立即使该进程中旧 OIDC 和 native 会话校验失败；重载通过重启进程完成，部署须同步更新所有副本。

管理投影 `GET /v1/identity-provider` 仅 realm 管理员可读，字段为 `enabled, realm, issuer, client_id, redirect_url, allow_signup, scim_enabled, group_roles`；不返回 client secret 或 SCIM token。对应工作台只读 BFF/界面由本轮集成任务接线。

## SCIM 支持范围

公共 BFF 根路径 `/scim/v2`，使用 `Authorization: Bearer <该 realm 的 SCIM token>`。支持 Users、Groups 的 GET/POST/PUT/PATCH/DELETE 和 ServiceProviderConfig；内部 Governance `/v1/scim/{realm}/...` 仍须现有服务认证，且校验单独的 realm provisioning token。

- `externalId` 必填、不可修改。Users 的 externalId 必须与该 IdP 的 OIDC `sub` 一致；不通过姓名或邮箱接管已有本地/JIT账号。Users 需 `userName,displayName,active`；enterprise User 扩展的 `department` 为现有治理部门 ID。
- Group 的 externalId 对应 `group_roles` 配置键，成员值是本 SCIM 接口返回的 User id；不支持嵌套组。映射目标角色必须存在且有效。
- PUT/PATCH/DELETE 必须提供当前 `If-Match: W/"N"`；版本失配返回 SCIM 412。GET 和写响应带 ETag。新增重复资源返回 409；删除资源返回 204，后续读取 404。
- PATCH 支持 displayName、userName、active、enterprise department，以及 members add/replace/remove、`members[value eq "ID"]` 删除；add/replace 支持无 path 属性对象。其他属性或操作明确拒绝。filter 仅支持 externalId/userName/displayName 的字符串 eq；支持 startIndex/count 分页，每页最多 200，目录查询上限 10000。
- 不支持 Bulk、sort、通用 SCIM 搜索语法、邮箱/name复杂模型、Schemas/ResourceTypes 自动发现或 IdP 厂商专用扩展。接入前需按上述字段映射；这不是完整 SCIM 规范实现。

目录更新先取得 realm 组织锁，再更新治理用户/角色和审计。用户资料、部门或 active 变化撤销当前会话；组角色变更撤销受影响会话。仅移除 SCIM 自己创建并仍归其所有的角色授权，保留独立手工授权。启动时重新收敛当前 group_roles 配置。禁用/删除用户不再保有目录组授权；删除同时更新组成员及 ETag。删除 subject 保留墓碑，禁止相同 subject 被重新创建成绕过撤权的新账号。最后有效管理员保护沿用现有治理规则。

## 桌面原生登录与退出

服务器独立窗口菜单提供“使用系统浏览器企业登录”和“退出此服务器账号”。企业登录在系统浏览器完成；远端 webview 无 native IPC 能力，也不接收 refresh token。

1. 原生端监听 `127.0.0.1` 随机非零端口，创建 state 和 S256 PKCE；Governance 将一次性流程绑定 realm、服务器 origin、窗口 ID、loopback URI、配置指纹，5 分钟过期。
2. 系统浏览器一次绑定 opaque flow ID，用 HttpOnly/Lax 短期桥接 cookie 完成现有 OIDC 登录。回环 URL 仅包含一次性 code/state，不含访问/刷新令牌。
3. 原生端验证 Host、路径、方法、state、code，再通过 HTTPS exchange。原生会话使用现有 auth_sessions；专用浏览器中间会话在 exchange 后删除。
4. 访问令牌 15 分钟，刷新凭据固定 30 天上限，每次刷新同时轮换二者；并发同 refresh 仅一次成功。凭据存入按 origin 哈希分隔的系统 keyring，绝不写入服务器地址簿。仅短期 HttpOnly/Strict cookie 注入独立临时 webview。
5. 同服务器登录、刷新与退出串行化；退出同步占位并记录 pending，取消迟到回调，阻止登录页导航自动恢复。离线退出保留待撤销记录；再次连接先撤销。IdP 被移除后也能按存储绑定撤销。keyring 写入/删除都失败时退出无法完成，会记录明确错误并阻止本进程继续恢复。
6. 已撤销/禁用身份、删除会话、SCIM撤权、配置变更或刷新过期均不能用 refresh 复活。暂时网络故障保留凭据；401 才清理失效凭据。远端响应不跟随重定向，读取上限 32 KiB。

刷新前进程崩溃或网络丢失可能使轮换后的凭据未能持久保存，此时需重新登录；不会回退使用已经轮换的旧凭据。删除 keyring 记录不能代替远端撤权，离线操作的服务器撤销仍需后续连接完成。

## 自动化验证

2026-12-03 本机测试使用隔离 PostgreSQL schema、本机模拟 IdP HTTP 服务及 macOS Rust 编译器；不修改上游目录，不提交或推送。当前结果：Governance 全模块真实 PostgreSQL `go test ./... -race -count=1` 663 项测试/子测试通过，随后新增独立账号碰撞保护在 store/server 定向 race 复验通过；0 项测试跳过（3 个无测试文件包）；`go vet ./...` 通过。user-auth 全模块 31 文件、241 项通过、4 项因本机 PDF/Office 解析依赖不可用跳过；身份相关 4 项全部通过。Rust 原生登录 7 项、服务器工作区 2 项通过，macOS `cargo check` 通过（2 个既有 dead_code 警告）；全平台 TypeScript、guard、`git diff --check` 通过，上游工作区无改动。原始临时报告 `/tmp/lumo-enterprise-go-race.json` 和 `/tmp/lumo-enterprise-user-auth.log` 仅作为本次运行证据，不替代仓库文档。独立需求与质量复核均已通过；附加复核证据见下文。

- 真 PostgreSQL：realm/issuer 隔离、SCIM ETag、手工角色保留、部门与配置变化撤权、删除墓碑及组成员更新；native 错窗口/PKCE/origin/config拒绝、code重放、8并发刷新仅一次成功、进程重建、过期/解绑/退出/移除provider拒绝。
- Governance HTTP：真实 RS256 JWT/JWKS、PKCE token endpoint、两个 realm 同subject独立；SCIM PATCH/过滤/412/404/租户 token 边界；原生登录prepare→bind→complete→exchange→重启refresh→配置移除后revoke。
- BFF HTTP：固定realm/origin、浏览器Origin/Fetch Metadata请求拒绝、原生桥接cookie和仅code/state回环、SCIM条件头/ETag透传。
- Rust：实际回环socket错误请求后正确回调、取消监听、旧generation不能释放退出占位、同origin串行/跨origin独立、HTTP重定向拒绝和响应大小上限。凭据名称origin隔离、模拟 keyring 中 pending 重载及写入失败时阻止恢复通过；未调用真实OS凭据库进行验收。

## 未执行的真实验收

真实企业 IdP 的账号/组字段映射、组织管理员策略及 SCIM 客户端兼容；macOS Keychain、Windows Credential Manager、Linux Secret Service/持久keyutils；多服务器窗口cookie隔离、系统浏览器回调和原生重启/离线退出；多副本配置发布/实际网络故障。这些需要真实账号、桌面交互及部署环境，本地自动化不替代这些验收。

### 原生落地页复核修复

独立需求复核发现 F16 登录成功和刷新恢复后固定打开服务器 `/`，在启用 `sessionTransport` 的部署中会被共享 owner 隔离返回 403；固定 `/lumo/chat` 又不适用于 carrier 装配。现将两条流程共有的成功分支改为同一已验证服务器 origin 下的 `/auth/native/landing`。BFF 使用现有 session 校验后跳转当前装配的 `appHome`：owned 模式为 `/lumo/chat`，carrier 模式为 `/?lumo=collaboration`。未登录、失效及跨 realm 会话返回 401，不跳转 `/auth/login`，避免再次触发自动刷新。共享 owner 拦截、cookie 属性和远端窗口能力保持原有边界。

新增 `user-auth/__tests__/native-landing.spec.ts` 直接对真实 BFF HTTP request listener 发起请求，无需开放本机端口。两种装配分别执行 exchange/refresh POST，再沿 Rust 实际成功导航地址校验落地重定向，共 4 项通过；owned 模式继续读取工作台取得 200，访问 `/` 仍为 403。每项还验证匿名、无效 token、跨 realm 及已登录后撤销的会话均为 401 且无重定向。native bridge 纯验证 1 项通过；本轮未开启 HTTP 测试开关的 3 项已有网络测试跳过，它们在上次完整 HTTP 回归中已通过。

## 独立复核结论

需求与 fresh 质量复核均通过，未保留已确认 P1/P2。需求审使用实际 HTTP 复验两种服务器装配的原生落地路径，并检查目录撤权、原生刷新与租户隔离。质量审新增 3 个独立真实 PostgreSQL/race 回归，覆盖同 ETag 并发只成功一次且投影原子、最后管理员拒绝时全事务回滚、错误 origin/window/realm/config 不消耗合法刷新凭据及轮换/重放/撤销。质量审定向 Go 共 16 个叶子用例通过；UI/BFF 23 项、Rust 4 项通过，3 项 opt-in HTTP 本轮未启用。临时报告：`/tmp/lumo-identity-spec-review/review.md` 与 `/tmp/lumo-identity-quality-review/review.md`。上述自动化结果不替代前文列出的真实 IdP 和原生系统验收。
