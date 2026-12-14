import { SESSION_ATTACHMENT_DOCUMENT_TYPES } from '../../../shared/seam-contracts/session-attachments.ts'
/** First-party text Session surface; its only business API is the owned transport. */
export const ownedChatHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lumo · 我的会话</title><style>
*{box-sizing:border-box}body{margin:0;background:#f7f8fa;color:#17212f;font:15px/1.65 system-ui,sans-serif}header{height:70px;display:flex;align-items:center;justify-content:space-between;padding:0 32px;background:#fff;border-bottom:1px solid #e4e8ef}header strong{font-size:20px;letter-spacing:-.6px}header a{color:#5c6879;text-decoration:none}main{max-width:1260px;margin:28px auto;display:grid;grid-template-columns:270px minmax(0,1fr);gap:22px;padding:0 24px}aside,section{min-width:0;background:white;border:1px solid #e4e8ef;border-radius:12px;padding:20px}h1{font-size:21px;margin:0 0 6px}p{color:#667286;margin:0 0 18px}button{border:1px solid #d8dfe9;border-radius:7px;padding:9px 14px;background:#fff;color:#263b54;cursor:pointer;font:inherit}.model-controls{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0 0 16px}.model-controls select{font:inherit;max-width:260px;padding:8px;border:1px solid #ccd5e2;border-radius:7px;background:white}.model-controls small{width:100%;color:#667286}.migration-panel{margin:0 0 16px;padding:12px 14px;border:1px solid #dce4ef;border-radius:8px;background:#f8faff}.migration-panel summary{cursor:pointer;font-weight:600}.migration-panel p{font-size:13px;margin:8px 0}.migration-panel .actions{margin-top:8px}.migration-panel select{font:inherit;max-width:100%;padding:8px;border:1px solid #ccd5e2;border-radius:7px;background:white}button.primary{background:#255ac8;border-color:#255ac8;color:#fff}button:disabled{opacity:.5;cursor:default}#sessions{list-style:none;padding:0;margin:18px 0;max-height:60vh;overflow:auto;scrollbar-gutter:stable}#sessions button{width:100%;margin-bottom:8px;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}#sessions button.active{background:#edf3ff;border-color:#8eace9}#history{height:52vh;min-height:260px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;padding:16px;background:#fafbfd;border:1px solid #eef1f5;border-radius:8px}.message{margin:0 0 18px}.message strong{display:block;font-size:12px;color:#78849a;margin-bottom:4px}.attachments{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0}.attachment-chip{max-width:100%;overflow-wrap:anywhere;display:inline-flex;gap:8px;align-items:center;padding:5px 9px;border:1px solid #dae3ee;border-radius:7px;background:#f5f8fd;font-size:12px}.attachment-chip>span{min-width:0}.attachment-chip button{flex-shrink:0;padding:0 4px;border:0;background:transparent}.attachment-upload{margin-top:10px;color:#5c6879;font-size:13px}.attachment-upload input{max-width:100%}.attachment-link{display:inline-block;color:#255ac8;text-decoration:underline;font-size:13px}form{margin-top:18px}textarea{width:100%;min-height:90px;padding:12px;border:1px solid #ccd5e2;border-radius:8px;font:inherit;resize:vertical}.actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:10px}#status{min-width:0;overflow-wrap:anywhere;color:#667286;font-size:13px;flex:1}.approval-panel{margin-top:16px}.approval-card{padding:16px;border:1px solid #d4def0;border-left:3px solid #255ac8;border-radius:9px;margin:12px 0;background:#f8faff}.approval-card h2{font-size:16px;margin:0 0 8px}.approval-card pre{max-height:310px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.7 ui-monospace,monospace;background:white;border:1px solid #e4e8ef;border-radius:6px;padding:12px}.approval-card p{font-size:13px;margin:4px 0 10px}.approval-card button{margin-right:8px}.empty{padding:12px 0;color:#667286;font-size:13px}button:focus-visible,select:focus-visible,textarea:focus-visible,input:focus-visible{outline:2px solid #255ac8;outline-offset:3px}.error{color:#b32932!important}@media(max-width:750px){main{grid-template-columns:1fr;margin:16px auto;padding:0 12px}header{padding:0 18px}aside{padding:14px}#sessions{max-height:140px;overflow:auto}#history{height:42vh}.model-controls select{max-width:100%}.actions #status{flex-basis:100%}.approval-card button{margin-bottom:8px}}</style><script src="/lumo/chat.js" defer></script></head><body><header><strong>Lumo</strong><a href="/auth/logout" id="logout">退出登录</a></header><main><aside><h1>我的会话</h1><p>独立保存的项目对话</p><button id="create" class="primary">新建会话</button><button id="fork" disabled>创建会话分支</button><button id="refresh-list" type="button">刷新会话列表</button><ul id="sessions" aria-label="我的会话列表"></ul><p id="sessions-empty" class="empty" hidden>还没有会话。新建一个会话，开始项目工作。</p><button id="more" hidden>加载更多</button></aside><section><h1 id="title">选择或新建会话</h1><p>在当前项目中继续对话</p><div class="model-controls"><label for="model-choice">会话模型</label><select id="model-choice" disabled aria-label="会话模型"></select><button id="apply-model" type="button" disabled>切换模型</button><button id="reload" type="button" disabled>重新读取</button><small id="model-state">选择会话后查看当前模型</small></div><details id="migration-panel" class="migration-panel" hidden><summary>会话迁移</summary><p id="migration-state" role="status"></p><p>保存检查点会冻结当前会话，恢复到所选节点后可继续；历史消息不会重新发送。目标节点须有空闲的独立工作区。</p><div class="actions"><label for="migration-target">目标节点</label><select id="migration-target" aria-label="迁移目标节点"></select><button id="migration-checkpoint" type="button">保存检查点</button><button id="migration-recover" type="button" hidden>在目标恢复</button><button id="migration-abort" type="button" hidden>撤销迁移</button><button id="migration-refresh" type="button">查询迁移状态</button></div></details><div id="history" aria-live="polite"><p class="empty">选择左侧会话，或新建会话开始对话。</p></div><div id="interactions" class="approval-panel" role="region" aria-label="待确认的外部操作"></div><form id="prompt"><textarea id="text" aria-label="消息" placeholder="输入消息，继续你的工作…"></textarea><div id="attachment-controls" class="attachment-upload" hidden><label>添加附件 <input id="attachment-files" type="file" multiple accept=".txt,.md,.csv,.json,.pdf,.docx,.xlsx,.pptx,image/png,image/jpeg,image/webp,image/gif"></label><button id="cancel-upload" type="button" hidden>取消上传</button><small> 文本、图片、PDF / Office · 每条消息最多 4 个；文档仅提取有界文字预览</small><details><summary>管理已上传附件</summary><p>每个会话最多保留 100 个可再次发送的附件。退役会释放发送名额；历史、分支和存储计费保留。</p><label>附件范围 <select id="attachment-status" aria-label="附件范围"><option value="active">可再次发送</option><option value="retired">已退役历史</option><option value="all">全部保留</option></select></label><button id="attachment-refresh" type="button">读取附件与容量</button><p id="attachment-usage" role="status">读取后查看当前名额及逻辑保留容量。</p><div id="uploaded-attachments" class="attachments"></div><button id="attachment-more" type="button" hidden>加载更多附件</button></details></div><div id="attachments" class="attachments"></div><div class="actions"><span id="status" role="status"></span><button id="cancel" type="button">停止</button><button id="send" class="primary">发送</button></div></form></section></main></body></html>`
export const ownedChatScript = String.raw`(() => {
const $ = id => document.getElementById(id);
const documentTypes = ${JSON.stringify(SESSION_ATTACHMENT_DOCUMENT_TYPES)};
let selected = '', cursor = '', generation = 0, modelView = null, modelSaving = false, promptBusy = false, uploadBusy = false, attachmentSaving = false, attachmentCursor = '', stagedAttachments = [], viewController = new AbortController(), uploadController = null, listing = false, migrationView = null, migrationBusy = false, migrationReads = 0, migrationUncertain = false;
const answering = new Set(), uncertainMigrations = new Map();
const current = (id, revision) => selected === id && generation === revision && !viewController.signal.aborted;
const status = (text, error = false) => { $('status').textContent = text; $('status').className = error ? 'error' : ''; };
function report(error) { if (error.name !== 'AbortError') status(error.message || '连接失败，请重新读取。', true); }
async function responseError(res) {
  const body = await res.json().catch(() => ({}));
  const messages = { session_fork_unavailable:'此会话尚无已完成的轮次，暂时无法创建分支。', session_model_busy:'请等待当前轮次和待发送消息完成后再切换模型。', session_model_changed:'模型选择已变化，已重新读取当前配置，请核对后再次选择。', session_model_unavailable:'模型未获批准或费率不可用，请联系管理员。', session_connector_denied:'外部操作未获当前权限授权，请检查项目与连接器权限。', session_connector_changed:'审批已变化或已过期，请重新读取并核对操作审计。', session_connector_unavailable:'连接器服务暂不可用，请稍后重新读取。', session_connector_busy:'连接器请求较多，请稍后重试。', connector_outcome_unknown:'外部操作结果未知，请先核对操作审计，勿直接重试。', storage_quota_exceeded:'项目存储配额已用尽，请清理文件或联系管理员调整配额后再上传。', session_attachment_invalid:'附件名称或内容无效，请检查文件后上传。', session_attachment_unsupported:'文件类型或编码不受支持，请使用 UTF-8 文本、常用图片或 PDF / DOCX / XLSX / PPTX。', session_attachment_too_large:'附件超过上传大小限制，请缩小文件后上传。', session_attachment_busy:'附件传输较多，请稍后重试。', session_attachment_retired:'附件已退役，请移除待发送项或选择新的附件。', session_attachment_capacity:'可再次发送的附件已达上限。请先退役不再发送的附件以释放名额；历史及存储配额仍保留。', session_attachment_denied:'当前会话无附件访问权限，请检查登录状态与项目权限。', session_attachment_unavailable:'附件存储服务暂不可用，请稍后重试。', session_pending_input:'此会话有中断后待确认的消息，请先核对历史；未自动重放。', session_execution_unavailable:'会话执行节点暂不可用，请稍后重新读取。', session_migration_busy:'会话正在执行、上传或恢复，请等待结束后再保存检查点。', session_migration_frozen:'检查点已保存，会话已冻结；请在目标节点恢复后继续。', session_migration_invalid:'检查点或目标环境校验未通过，owner 未切换；请检查节点模型策略、快照和独立工作区。', session_migration_unavailable:'迁移服务暂不可用，请查询迁移状态后再操作。', session_migration_unknown:'迁移提交结果尚未确认，请先查询迁移状态；请勿重新发送历史消息。' };
  const code = body && typeof body.error === 'string' ? body.error : '';
  let message = Object.hasOwn(messages,code) ? messages[code] : res.status === 401 ? '登录已失效，请重新登录。' : res.status === 403 ? '操作未获授权，请检查登录状态与项目权限。' : '请求失败，请重新读取后重试。';
  const retry = res.headers.get('retry-after'); if (res.status === 429 && /^\d{1,2}$/.test(retry || '') && Number(retry) >= 1 && Number(retry) <= 60) message += '建议等待 ' + retry + ' 秒。';
  return Object.assign(Error(message), { code });
}
async function api(action, request, signal) {
  const res = await fetch('/lumo/sessions/' + action, { method:'POST', headers:{'content-type':'application/json','x-lumo-auth-request':'1'}, body:JSON.stringify(request), signal });
  if (res.status === 401) { location.href = '/auth/login'; throw Error('登录已失效'); }
  if (!res.ok) {
    throw await responseError(res);
  }
  return res.json();
}
const recovery = document.createElement('details'); recovery.id = 'connector-recovery'; recovery.className = 'migration-panel';
recovery.innerHTML = '<summary>核查外部操作</summary><p>输入操作回执编号，读取当前状态。结果未知时先核对外部记录；查询和核查不会重放原操作。</p><form id="connector-inspect-form"><label>回执编号 <input id="connector-receipt" required pattern="[a-f0-9]{48}" maxlength="48" aria-label="外部操作回执编号"></label><button id="connector-inspect" type="submit">读取操作回执</button><button id="connector-query" type="button" disabled>查询外部结果</button></form><p id="connector-recovery-status" role="status"></p><pre id="connector-receipt-view"></pre><form id="connector-investigate-form" hidden><label>核查结论 <select id="connector-outcome"><option value="inconclusive">尚不能确认</option><option value="effect_confirmed">确认已生效</option><option value="effect_absent">确认未生效</option></select></label><label>核查证据 <textarea id="connector-evidence" required maxlength="2048" aria-label="外部操作核查证据"></textarea></label><label>核查说明 <textarea id="connector-note" required maxlength="4096" aria-label="外部操作核查说明"></textarea></label><label>外部资源编号 <input id="connector-resource" maxlength="512" aria-label="外部资源编号"></label><button id="connector-investigate" type="submit">提交人工核查</button></form>';
$('prompt').before(recovery);
let recoverySequence = 0, recoveryReceipt = '', recoveryBusy = false;
function resetRecovery() { recoverySequence++; recoveryReceipt = ''; recoveryBusy = false; $('connector-receipt').value = ''; $('connector-receipt-view').textContent = ''; $('connector-recovery-status').textContent = ''; $('connector-investigate-form').hidden = true; $('connector-inspect').disabled = false; $('connector-query').disabled = true; $('connector-investigate').disabled = false; for (const key of ['connector-evidence','connector-note','connector-resource']) $(key).value = ''; }
$('connector-receipt').oninput = () => { recoverySequence++; recoveryReceipt = ''; $('connector-receipt-view').textContent = ''; $('connector-investigate-form').hidden = true; $('connector-query').disabled = true; };
async function recoverConnector(action, investigation) {
  if (!selected || recoveryBusy) return;
  const receiptId = $('connector-receipt').value.trim(); if (!/^[a-f0-9]{48}$/.test(receiptId) || action !== 'connectorInspect' && receiptId !== recoveryReceipt) return;
  const id = selected, revision = generation, read = ++recoverySequence; recoveryBusy = true;
  for (const key of ['connector-inspect','connector-query','connector-investigate']) $(key).disabled = true;
  $('connector-recovery-status').textContent = '正在核查…';
  try {
    const view = await api(action,{sessionId:id,receiptId,...(investigation ? {investigation} : {})},viewController.signal);
    if (!current(id,revision) || read !== recoverySequence) return;
    if (view.receipt?.id !== receiptId || !view.execution || view.execution.connectorId !== view.receipt.connector_id || view.execution.operation !== view.receipt.operation) throw Error('操作回执不匹配，请重新读取。');
    recoveryReceipt = receiptId; $('connector-receipt-view').textContent = JSON.stringify(view,null,2);
    const unknown = view.execution.state === 'unknown'; $('connector-investigate-form').hidden = !unknown;
    $('connector-query').disabled = !unknown;
    $('connector-recovery-status').textContent = action === 'connectorInvestigate' ? '人工核查已记录；补偿仍需要新的明确批准。' : '已读取当前操作回执。';
  } catch(error) { if (current(id,revision) && read === recoverySequence) { recoveryReceipt = ''; $('connector-receipt-view').textContent = ''; $('connector-investigate-form').hidden = true; $('connector-query').disabled = true; $('connector-recovery-status').textContent = error.message || '核查未确认，请重新读取。'; } }
  finally { if (current(id,revision)) { recoveryBusy = false; $('connector-inspect').disabled = false; $('connector-investigate').disabled = false; } }
}
$('connector-inspect-form').onsubmit = event => { event.preventDefault(); void recoverConnector('connectorInspect'); };
$('connector-query').onclick = () => void recoverConnector('connectorQuery');
$('connector-investigate-form').onsubmit = event => { event.preventDefault(); const resourceId = $('connector-resource').value.trim(); void recoverConnector('connectorInvestigate',{outcome:$('connector-outcome').value,evidence:$('connector-evidence').value,note:$('connector-note').value,...(resourceId ? {resourceId} : {})}); };

function render(events) {
  const root = $('history'), nearEnd = root.scrollHeight - root.scrollTop - root.clientHeight < 80, previous = root.scrollTop;
  root.replaceChildren();
  for (const item of events) {
    const event = item.event || item, data = event.data || {};
    if (!['user/message','assistant/message'].includes(event.type)) continue;
    const content = data.content || (data.message && data.message.content) || [];
    const text = typeof content === 'string' ? content : content.filter(p => p.type === 'text').map(p => p.text).join('');
    if (!text) continue;
    const div = document.createElement('div'); div.className = 'message';
    const label = document.createElement('strong'); label.textContent = event.type === 'user/message' ? '你' : 'Lumo'; div.append(label);
    let at = 0;
    for (const match of text.matchAll(/\[lumo-attachment:(att_[a-f0-9]{48})\]/g)) {
      div.append(document.createTextNode(text.slice(at,match.index)));
      const link = document.createElement('a'); link.className = 'attachment-link'; link.textContent = '附件 · 下载'; link.href = '/lumo/session-attachments/' + selected + '/' + match[1]; link.setAttribute('download',''); div.append(link); at = match.index + match[0].length;
    }
    div.append(document.createTextNode(text.slice(at))); root.append(div);
  }
  if (!root.childElementCount) { const empty = document.createElement('p'); empty.className = 'empty'; empty.textContent = '还没有消息。发送第一条消息，开始这个项目会话。'; root.append(empty); }
  root.dataset.loaded = 'true'; root.scrollTop = nearEnd ? root.scrollHeight : previous;
}
function modelControls() {
  const frozen = migrationView?.migration?.state === 'checkpointed' || migrationUncertain;
  const ready = Boolean(selected && modelView && modelView.can_select && !modelSaving && !promptBusy && !migrationBusy && !frozen);
  $('model-choice').disabled = !ready; $('apply-model').disabled = !ready;
  $('send').disabled = !selected || modelSaving || promptBusy || uploadBusy || attachmentSaving || migrationBusy || frozen; $('text').disabled = promptBusy; $('cancel').disabled = !selected || migrationBusy || frozen;
  $('fork').disabled = !selected || migrationBusy || frozen;
  $('migration-target').disabled = migrationBusy || frozen; $('migration-checkpoint').disabled = !selected || !migrationView?.targets?.length || migrationBusy || frozen || promptBusy || uploadBusy || attachmentSaving || modelSaving;
  $('migration-abort').disabled = migrationBusy || migrationView?.migration?.state !== 'checkpointed'; $('migration-abort').hidden = migrationView?.migration?.state !== 'checkpointed';
  $('migration-recover').disabled = migrationBusy || migrationView?.migration?.state !== 'checkpointed'; $('migration-recover').hidden = migrationView?.migration?.state !== 'checkpointed'; $('migration-refresh').disabled = !selected || migrationBusy;
  $('reload').disabled = !selected; $('attachment-files').disabled = !selected || uploadBusy || attachmentSaving || promptBusy || migrationBusy || frozen;
  for (const button of [...$('attachments').querySelectorAll('button'),...$('uploaded-attachments').querySelectorAll('button')]) button.disabled = promptBusy || uploadBusy || attachmentSaving || migrationBusy || frozen;
  $('attachment-refresh').disabled = !selected || promptBusy || uploadBusy || attachmentSaving || migrationBusy || frozen;
  $('attachment-status').disabled = $('attachment-refresh').disabled; $('attachment-more').disabled = $('attachment-refresh').disabled;
  $('attachment-controls').hidden = !(modelView && modelView.attachment_policy); $('cancel-upload').hidden = !uploadBusy;
}
async function refreshModels(id = selected, revision = generation) {
  if (!id) return;
  const view = await api('models',{sessionId:id},viewController.signal);
  if (!current(id,revision)) return;
  const draft = $('model-choice').value, wasDirty = modelView && draft !== modelView.selected_choice_id;
  modelView = view; $('model-choice').replaceChildren();
  for (const choice of view.choices || []) { const option = document.createElement('option'); option.value = choice.id; option.textContent = choice.label; $('model-choice').append(option); }
  $('model-choice').value = wasDirty && (view.choices || []).some(choice => choice.id === draft) ? draft : view.selected_choice_id;
  const choice = (view.choices || []).find(choice => choice.id === view.selected_choice_id);
  $('model-state').textContent = '当前模型：' + (choice ? choice.label : '不可用') + (view.can_select ? ' · 仅对后续轮次生效' : ' · 固定模型或当前轮次尚未结束'); modelControls();
}
$('apply-model').onclick = async () => {
  if (!selected || !modelView || !modelView.can_select || modelSaving || promptBusy) return;
  const id = selected, revision = generation, view = modelView, choice = $('model-choice').value;
  modelSaving = true; modelControls();
  try { await api('selectModel',{sessionId:id,choice_id:choice,expected_revision:view.selection_revision,policy_digest:view.policy_digest},viewController.signal); if (current(id,revision)) status('模型已保存，将用于后续轮次'); }
  catch(e) { if (current(id,revision)) report(e); }
  finally { if (current(id,revision)) { modelSaving = false; await refreshModels(id,revision).catch(e => { modelView = null; report(e); }); modelControls(); } }
};
async function refreshInteractions(id = selected, revision = generation) {
  if (!id) return;
  const view = await api('interactionList',{sessionId:id},viewController.signal);
  if (!current(id,revision)) return;
  const root = $('interactions'); root.replaceChildren();
  for (const pending of view.questions || []) {
    const question = pending.questions && pending.questions[0]; if (!question) continue;
    const card = document.createElement('div'); card.className = 'approval-card';
    const title = document.createElement('h2'); title.textContent = '确认外部操作';
    const summary = document.createElement('p'); summary.textContent = question.question;
    const detail = document.createElement('pre'); detail.textContent = question.detail || '';
    const expiry = document.createElement('p'), expired = Date.parse(pending.expiresAt) <= Date.now();
    expiry.textContent = expired ? '审批已过期，无法执行；请重新读取操作状态。' : '有效期至 ' + new Date(pending.expiresAt).toLocaleString() + ' · 仅执行一次';
    card.append(title,summary,detail,expiry);
    for (const decision of ['approve','reject']) {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = decision === 'approve' ? '确认并执行一次' : '拒绝';
      if (decision === 'approve') button.className = 'primary'; button.disabled = answering.has(pending.questionId) || expired;
      button.onclick = async () => {
        if (!current(id,revision) || answering.has(pending.questionId) || Date.parse(pending.expiresAt) <= Date.now()) return;
        answering.add(pending.questionId); for (const control of card.querySelectorAll('button')) control.disabled = true;
        try { await api('interactionAnswer',{sessionId:id,answer:{questionId:pending.questionId,receiptId:pending.receiptId,digest:pending.digest,revision:pending.revision,decision}},viewController.signal); if (current(id,revision)) status(decision === 'approve' ? '已确认，请等待操作结果；确认不代表外部操作已完成。' : '已拒绝外部操作'); }
        catch(e) { if (current(id,revision)) { if (e.name !== 'AbortError' && !e.code) status('审批提交结果尚未确认，请重新读取审批与操作审计，勿重复执行。',true); else report(e); } }
        finally { answering.delete(pending.questionId); if (current(id,revision)) await refreshInteractions(id,revision).catch(report); }
      };
      card.append(button);
    }
    root.append(card);
  }
  for (const ask of (view.asks || []).filter(a => a.source && a.source.kind === 'session' && a.kind !== 'approval' && a.status === 'pending')) {
    const card = document.createElement('div'); card.className = 'approval-card';
    const title = document.createElement('h2'); title.textContent = ask.title || 'Agent 提问';
    card.append(title);
    if (ask.detail) { const detail = document.createElement('p'); detail.textContent = ask.detail; card.append(detail); }
    const send = async (value, controls) => {
      if (!current(id,revision) || answering.has(ask.id)) return;
      answering.add(ask.id); for (const control of controls) control.disabled = true;
      try { await api('interactionAnswer',{sessionId:id,answer:{askId:ask.id,value:value}},viewController.signal); if (current(id,revision)) status('已回答，Agent 将继续'); }
      catch(e) { if (current(id,revision)) report(e); }
      finally { answering.delete(ask.id); if (current(id,revision)) await refreshInteractions(id,revision).catch(report); }
    };
    if (ask.kind === 'choice') {
      const buttons = (ask.options || []).map(option => { const b = document.createElement('button'); b.type = 'button'; b.textContent = option.label; return [b, option.id]; });
      for (const [b, value] of buttons) { b.onclick = () => send(value, buttons.map(x => x[0])); card.append(b); }
    } else {
      const input = document.createElement('textarea'); input.setAttribute('aria-label','回答 Agent 提问');
      const b = document.createElement('button'); b.type = 'button'; b.className = 'primary'; b.textContent = '提交回答';
      b.onclick = () => { const value = input.value.trim(); if (value) send(value, [b, input]); };
      card.append(input, b);
    }
    root.append(card);
  }
}
let migrationTimer;
async function refreshMigration(id = selected, revision = generation) {
  if (!id) return; const read = ++migrationReads;
  let view;
  try { view = await api('migrationStatus',{sessionId:id},viewController.signal); }
  catch(error) { if (error.code !== 'session_migration_unavailable') throw error; if (current(id,revision) && read === migrationReads && migrationView) { $('migration-state').textContent = '迁移状态暂不可用，请稍后查询。'; } return; }
  if (!current(id,revision) || read !== migrationReads || !Array.isArray(view.targets)) return;
  migrationView = view; $('migration-panel').hidden = false;
  const draft = $('migration-target').value; $('migration-target').replaceChildren();
  for (const target of view.targets) { if (typeof target !== 'string') continue; const option = document.createElement('option'); option.value = target; option.textContent = target; $('migration-target').append(option); }
  if (view.targets.includes(draft)) $('migration-target').value = draft;
  const receipt = view.migration;
  if (receipt && receipt.id + ':' + receipt.state !== uncertainMigrations.get(id)) uncertainMigrations.delete(id);
  migrationUncertain = uncertainMigrations.has(id);
  clearTimeout(migrationTimer);
  $('migration-state').textContent = migrationUncertain ? '迁移提交结果尚未确认，请继续查询状态；历史消息不会重发。' : receipt?.state === 'checkpointed' ? '检查点已保存 · ' + receipt.source_node_id + ' → ' + receipt.target_node_id + ' · 等待恢复' + (receipt.expires_at ? ' · 到期时间 ' + new Date(receipt.expires_at).toLocaleString() : '') : receipt?.state === 'aborted' ? '迁移已撤销，继续使用原节点 ' + receipt.source_node_id : receipt?.state === 'expired' ? '检查点已过期，继续使用原节点 ' + receipt.source_node_id : receipt?.state === 'activated' ? '已恢复至 ' + receipt.target_node_id : '当前会话尚未保存迁移检查点。';
  if (receipt?.state === 'checkpointed' && receipt.expires_at) {
    migrationTimer = setTimeout(() => { if (current(id,revision) && !migrationBusy) $('migration-refresh').click(); }, Math.max(5000, Date.parse(receipt.expires_at) - Date.now() + 500));
  }
  if (receipt?.state === 'checkpointed') { $('migration-panel').open = true; $('history').textContent = '会话已冻结。可在目标节点恢复，或撤销迁移后在原节点继续。'; $('history').dataset.loaded = 'true'; }
  modelControls();
}
async function migrate(action) {
  if (!selected || migrationBusy || promptBusy || uploadBusy || modelSaving) return;
  const id = selected, revision = generation, receipt = migrationView?.migration;
  if (action !== 'checkpoint' && receipt?.state !== 'checkpointed') return;
  const request = action !== 'checkpoint' ? {sessionId:id,migrationId:receipt.id} : {sessionId:id,targetNodeId:$('migration-target').value};
  if (action === 'checkpoint' && (migrationUncertain || !migrationView?.targets?.includes(request.targetNodeId) || receipt?.state === 'checkpointed')) return;
  migrationBusy = true; migrationReads++; modelControls();
  let ready = false;
  try { const result = await api(action,request,viewController.signal); if (!current(id,revision)) return; ready = action !== 'checkpoint' && result.ready === true; status(action === 'abortMigration' && ready ? '已回到原节点，可以继续对话。' : ready ? '已在目标节点恢复，可以继续对话。' : '检查点已保存，请在目标节点恢复。'); }
  catch(error) { if (current(id,revision)) { if (error.name !== 'AbortError' && !error.code || error.code === 'session_migration_unknown') { uncertainMigrations.set(id,receipt ? receipt.id + ':' + receipt.state : ''); migrationUncertain = true; status('迁移提交结果尚未确认，请先查询迁移状态；请勿重复发送历史消息。',true); } else report(error); } }
  finally { if (current(id,revision)) { await refreshMigration(id,revision).catch(report); migrationBusy = false; modelControls(); } }
  if (ready && current(id,revision)) void open(id,true);
}
$('migration-checkpoint').onclick = () => { void migrate('checkpoint'); };
$('migration-abort').onclick = () => { void migrate('abortMigration'); };
$('migration-recover').onclick = () => { void migrate('recover'); };
$('migration-refresh').onclick = async () => {
  if (!selected || migrationBusy) return; const id = selected, revision = generation;
  try { await refreshMigration(id,revision); if (current(id,revision) && ['activated','aborted','expired'].includes(migrationView?.migration?.state)) void open(id,true); } catch(error) { if (current(id,revision)) report(error); }
};
async function refresh(id = selected, revision = generation) {
  await refreshMigration(id,revision);
  if (!current(id,revision) || migrationUncertain || migrationView?.migration?.state === 'checkpointed') return;
  const results = await Promise.allSettled([
    api('events',{address:{kind:'session',sessionId:id},maxMessages:100},viewController.signal).then(data => { if (current(id,revision)) render(data.records || data.events || []); }),
    refreshInteractions(id,revision), refreshModels(id,revision),
  ]);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}
async function open(id, preserveDraft = false) {
  viewController.abort(); uploadController?.abort(); viewController = new AbortController();
  uploadController = null; uploadBusy = false; attachmentSaving = false; promptBusy = false; modelSaving = false; migrationView = null; migrationBusy = false; migrationUncertain = uncertainMigrations.has(id); migrationReads++; $('migration-panel').hidden = !migrationUncertain; $('migration-target').replaceChildren();
  if (migrationUncertain) { $('migration-panel').open = true; $('migration-state').textContent = '迁移提交结果尚未确认，请查询状态；历史消息不会重发。'; }
  $('interactions').replaceChildren(); $('uploaded-attachments').replaceChildren(); attachmentCursor = ''; $('attachment-more').hidden = true; $('attachment-usage').textContent = '读取后查看当前名额及逻辑保留容量。';
  if (!preserveDraft && selected !== id) { stagedAttachments = []; $('text').value = ''; renderAttachments(); }
  selected = id; modelView = null; const revision = ++generation; resetRecovery(); modelControls();
  $('history').replaceChildren(); $('history').dataset.loaded = 'false'; $('history').textContent = '正在读取会话…'; $('history').setAttribute('aria-busy','true');
  $('title').textContent = '项目会话';
  for (const el of $('sessions').querySelectorAll('button')) el.classList.toggle('active',el.dataset.id === id);
  status('加载中…');
  try { await refresh(id,revision); if (!current(id,revision)) return; if ($('status').textContent === '加载中…') status(''); }
  catch(e) { if (current(id,revision)) { if ($('history').dataset.loaded !== 'true') $('history').textContent = '会话读取未完成。可点击“重新读取”恢复；已输入的消息会保留。'; report(e); } return; }
  finally { if (current(id,revision)) $('history').setAttribute('aria-busy','false'); }
  if (migrationUncertain || migrationView?.migration?.state === 'checkpointed') return;
  while (current(id,revision)) {
    let running = false;
    try { const result = await api('wait',{sessionId:id,timeoutMs:2000,maxMessages:20},viewController.signal); running = Boolean(result.state && result.state.running); if (!current(id,revision)) return; await refresh(id,revision); }
    catch(e) { if (current(id,revision)) report(e); return; }
    await new Promise(resolve => setTimeout(resolve,running ? 500 : 2000));
  }
}
async function list(after = '') {
  if (listing) return; listing = true; $('more').disabled = true; $('refresh-list').disabled = true; $('sessions').setAttribute('aria-busy','true');
  try {
    const result = await api('list',after ? {after} : {});
    if (!after) $('sessions').replaceChildren();
    for (const row of result.owners || []) {
      if ([...$('sessions').querySelectorAll('button')].some(button => button.dataset.id === row.session_ref)) continue;
      const button = document.createElement('button'); button.textContent = (row.parent_session_ref ? '分支 · ' : '') + new Date(row.created_at).toLocaleString(); button.dataset.id = row.session_ref;
      button.onclick = () => { void open(row.session_ref); }; const li = document.createElement('li'); li.append(button); $('sessions').append(li);
    }
    $('sessions-empty').hidden = Boolean($('sessions').childElementCount); cursor = result.next_cursor; $('more').hidden = !cursor;
  } finally { listing = false; $('more').disabled = false; $('refresh-list').disabled = false; $('sessions').setAttribute('aria-busy','false'); }
}
$('refresh-list').onclick = () => { void list().catch(report); };
$('reload').onclick = () => { if (selected) void open(selected,true); };
$('create').onclick = async () => {
  const revision = generation; $('create').disabled = true;
  try { const result = await api('create',{}); if (generation === revision) void open(result.sessionId); await list().catch(() => { if (selected === result.sessionId) status('会话已创建，列表刷新失败；可继续对话，或刷新会话列表。',true); }); }
  catch(e) { if (generation === revision) report(e); }
  finally { $('create').disabled = false; }
};
$('fork').onclick = async () => {
  if (!selected || $('fork').disabled) return;
  const source = selected, revision = generation; $('fork').disabled = true;
  try { const result = await api('fork',{sessionId:source}); if (current(source,revision)) void open(result.sessionId); await list().catch(() => { if (selected === result.sessionId) status('会话分支已创建，列表刷新失败；可继续对话，或刷新会话列表。',true); }); }
  catch(e) { if (current(source,revision)) report(e); }
  finally { $('fork').disabled = !selected; }
};
$('more').onclick = () => { void list(cursor).catch(report); };
function renderAttachments() {
  $('attachments').replaceChildren();
  for (const receipt of stagedAttachments) {
    const chip = document.createElement('span'); chip.className = 'attachment-chip';
    const name = document.createElement('span'); name.textContent = receipt.name + ' · ' + Math.ceil(receipt.bytes / 1024) + ' KB';
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '退役'; remove.setAttribute('aria-label','退役 ' + receipt.name);
    remove.onclick = () => { void retireAttachment(receipt); }; chip.append(name,remove); $('attachments').append(chip);
  }
}
async function retireAttachment(receipt) {
  if (!selected || promptBusy || uploadBusy || attachmentSaving || migrationBusy || migrationUncertain || migrationView?.migration?.state === 'checkpointed') return;
  const id = selected, revision = generation; attachmentSaving = true; modelControls();
  try {
    await api('retireAttachment',{sessionId:id,receipt_id:receipt.receipt_id},viewController.signal);
    if (current(id,revision)) {
      stagedAttachments = stagedAttachments.filter(r => r.receipt_id !== receipt.receipt_id); renderAttachments();
      for (const row of $('uploaded-attachments').children) if (row.dataset.receipt === receipt.receipt_id) row.remove();
      await readAttachmentInventory(id,revision,'');
      if (current(id,revision)) status('附件已退役，发送名额已释放；已发送的历史附件仍可读取，存储计费保留。');
    }
  } catch(e) { if (current(id,revision)) report(e); }
  finally { if (current(id,revision)) { attachmentSaving = false; modelControls(); } }
}
async function readAttachmentInventory(id,revision,after) {
  const selectedStatus = $('attachment-status').value;
  const pageLimit = selectedStatus === 'active' ? 100 : 50;
  const view = await api('attachmentInventory',{sessionId:id,status:selectedStatus,limit:pageLimit,...(after?{after}:{})},viewController.signal);
  if (!current(id,revision)) return;
  const usage = view.usage;
  if (!usage || !Array.isArray(view.receipts) || view.receipts.length > pageLimit || typeof view.next_cursor !== 'string' || usage.accounting !== 'logical-retained-reference-bytes' || usage.retirement_releases_quota !== false || usage.active_limit !== 100 || ['total_count','active_count','retired_count','total_bytes','active_bytes','retired_bytes'].some(key => !Number.isSafeInteger(usage[key]) || usage[key] < 0) || usage.total_count !== usage.active_count + usage.retired_count || usage.total_bytes !== usage.active_bytes + usage.retired_bytes || (view.next_cursor && (!/^att_[a-f0-9]{48}$/.test(view.next_cursor) || view.next_cursor !== view.receipts.at(-1)?.receipt_id))) throw Error('附件容量回执不完整，请重新读取。');
  const root = $('uploaded-attachments'); if (!after) root.replaceChildren();
  if (selectedStatus === 'active' && !after && !view.next_cursor) { const active = new Set(view.receipts.map(r => r.receipt_id)); stagedAttachments = stagedAttachments.filter(r => active.has(r.receipt_id)); }
  for (const receipt of view.receipts) {
    if (!receipt.retired_at) continue;
    stagedAttachments = stagedAttachments.filter(r => r.receipt_id !== receipt.receipt_id);
  }
  renderAttachments();
  $('attachment-usage').textContent = '可再次发送 ' + usage.active_count + '/' + usage.active_limit + '；已退役 ' + usage.retired_count + '；累计保留 ' + usage.total_count + '。逻辑计费 ' + usage.total_bytes + ' 字节（可发送 ' + usage.active_bytes + '，已退役 ' + usage.retired_bytes + '）；分支按引用计费，此值不代表磁盘占用。';
  for (const receipt of view.receipts) {
    const row = document.createElement('span'); row.className = 'attachment-chip'; row.dataset.receipt = receipt.receipt_id;
    const name = document.createElement('span'); name.textContent = receipt.name + (receipt.retired_at ? ' · 已退役' : ''); row.append(name);
    const download = document.createElement('a'); download.textContent = '下载'; download.href = '/lumo/session-attachments/' + id + '/' + receipt.receipt_id; download.setAttribute('download',''); row.append(download);
    if (!receipt.retired_at) {
      const add = document.createElement('button'); add.type = 'button'; add.textContent = '加入待发送';
      add.onclick = () => {
        if (!current(id,revision) || add.disabled) return;
        if (!stagedAttachments.some(r => r.receipt_id === receipt.receipt_id)) {
          if (stagedAttachments.length >= (modelView?.attachment_policy?.max_per_message || 4)) { status('单条消息的附件数量超限',true); return; }
          stagedAttachments.push(receipt); renderAttachments(); modelControls();
        }
      };
      const retire = document.createElement('button'); retire.type = 'button'; retire.textContent = '退役'; retire.onclick = () => { void retireAttachment(receipt); };
      row.append(add,retire);
    }
    root.append(row);
  }
  attachmentCursor = view.next_cursor; $('attachment-more').hidden = !attachmentCursor;
  if (!root.children.length) root.textContent = selectedStatus === 'active' ? '没有可再次发送的附件。' : '此范围没有附件。';
}
async function loadAttachmentInventory(after = '') {
  if (!selected || $('attachment-refresh').disabled) return;
  const id = selected, revision = generation; attachmentSaving = true; modelControls();
  try { await readAttachmentInventory(id,revision,after); if (current(id,revision)) status('附件及逻辑保留容量已读取；已退役的待发送项已移除。'); }
  catch(e) { if (current(id,revision)) { attachmentCursor = ''; $('attachment-more').hidden = true; $('attachment-usage').textContent = '容量读取失败，请重新读取。'; report(e); } }
  finally { if (current(id,revision)) { attachmentSaving = false; modelControls(); } }
}
$('attachment-refresh').onclick = () => { void loadAttachmentInventory(); };
$('attachment-status').onchange = () => { attachmentCursor = ''; $('attachment-more').hidden = true; $('uploaded-attachments').replaceChildren(); void loadAttachmentInventory(); };
$('attachment-more').onclick = () => { if (attachmentCursor) void loadAttachmentInventory(attachmentCursor); };
$('cancel-upload').onclick = () => uploadController?.abort();
$('attachment-files').onchange = async () => {
  if (!selected || !modelView?.attachment_policy || uploadBusy || attachmentSaving) return;
  const id = selected, revision = generation, files = Array.from($('attachment-files').files || []), policy = modelView.attachment_policy;
  $('attachment-files').value = ''; if (!files.length) return;
  if (files.length + stagedAttachments.length > policy.max_per_message) { status('单条消息的附件数量超限',true); return; }
  const controller = new AbortController(); uploadController = controller; uploadBusy = true; modelControls();
  const signal = AbortSignal.any([controller.signal,viewController.signal]);
  try {
    for (const file of files) {
      signal.throwIfAborted();
      if (file.size > policy.max_upload_bytes || file.size < 1) throw Error('附件为空或超过上传大小限制');
      const documentMime = documentTypes['.' + file.name.split('.').at(-1).toLowerCase()];
      const mime = file.type || documentMime || (/\.md$/i.test(file.name) ? 'text/markdown' : /\.csv$/i.test(file.name) ? 'text/csv' : /\.json$/i.test(file.name) ? 'application/json' : /\.txt$/i.test(file.name) ? 'text/plain' : 'application/octet-stream');
      status('正在上传 ' + file.name + '…');
      const response = await fetch('/lumo/session-attachments/' + id,{method:'POST',headers:{'x-lumo-auth-request':'1','content-type':mime,'x-lumo-attachment-name':encodeURIComponent(file.name)},body:file,signal});
      if (!response.ok) throw await responseError(response);
      const receipt = await response.json(); signal.throwIfAborted();
      if (!current(id,revision)) return; stagedAttachments.push(receipt); renderAttachments(); $('attachment-usage').textContent = '上传已完成，请重新读取容量。'; attachmentCursor = ''; $('attachment-more').hidden = true;
    }
    if (current(id,revision)) status('附件已就绪，发送后可用于本轮对话');
  } catch(e) { if (current(id,revision)) { if (signal.aborted) status('已取消上传，已就绪的附件仍保留。'); else report(e); } }
  finally { if (uploadController === controller) { uploadController = null; uploadBusy = false; modelControls(); } }
};
$('prompt').onsubmit = async event => {
  event.preventDefault();
  if (!selected) { status('请先新建会话',true); return; }
  if (promptBusy || uploadBusy || attachmentSaving || migrationBusy || migrationUncertain || migrationView?.migration?.state === 'checkpointed' || (!$('text').value.trim() && !stagedAttachments.length)) return;
  const id = selected, revision = generation, content = [{type:'text',text:$('text').value},...stagedAttachments.map(receipt => ({type:'attachment',receipt_id:receipt.receipt_id}))];
  promptBusy = true; modelControls();
  try { await api('prompt',{sessionId:id,requestId:crypto.randomUUID(),content,mode:'queue'},viewController.signal); if (!current(id,revision)) return; $('text').value = ''; stagedAttachments = []; renderAttachments(); status('已发送'); await refresh(id,revision); }
  catch(e) { if (current(id,revision)) report(e); }
  finally { if (current(id,revision)) { promptBusy = false; modelControls(); } }
};
$('cancel').onclick = async () => { if (!selected) return; const id = selected, revision = generation; try { await api('cancel',{sessionId:id},viewController.signal); if (current(id,revision)) status('停止请求已提交'); } catch(e) { if (current(id,revision)) report(e); } };
$('logout').onclick = async e => { e.preventDefault(); viewController.abort(); uploadController?.abort(); await fetch('/auth/logout',{method:'POST',headers:{'x-lumo-auth-request':'1'}}); location.href = '/auth/login'; };
window.addEventListener('pagehide',() => { clearTimeout(migrationTimer); generation++; viewController.abort(); uploadController?.abort(); },{once:true});
modelControls(); list().catch(report);
})();`
