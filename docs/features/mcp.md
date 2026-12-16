# MCP 自动化聊天

EverChat 提供同域 `/mcp` 接口。Streamable HTTP 客户端可通过浏览器 OAuth 授权或使用 API Key。生成结果保存为普通对话，可在网页中查看、搜索和继续。MCP 不提供临时模式或模型 JSON Schema 输出。

## 用 OAuth 连接

1. 在客户端添加「设置 → MCP」显示的接口地址，例如 `https://chat.example.com/mcp`，选择 OAuth。
2. 在浏览器通过 Cloudflare Access 登录 EverChat，核对应用名称和回调地址，再点「允许访问」。
3. 返回客户端。客户端会交换授权码，并在访问令牌过期时刷新。

OAuth 支持使用 Client ID Metadata Document（CIMD）的客户端。授权范围 `mcp:use` 允许调用模型并访问本连接创建的对话、任务和附件。模型调用可能产生费用，系统提示词正文不会向 OAuth 客户端公开。刷新期间可使用原有的 `runRef`、`continuation` 和 `requestId`。

EverChat 随版本固定 [Codex](https://chatgpt.com/oauth/codex/client.json) 和 [ChatGPT](https://chatgpt.com/oauth/client.json) 的官方稳定客户端 ID 及回调地址。遇到 Workers 访问客户端元数据时的 403 时，这两个客户端仍可发起授权。其他 CIMD 客户端的元数据由 Worker 在线读取并校验。 [Cloudflare 上游记录](https://github.com/cloudflare/workers-oauth-provider/issues/333)

「设置 → MCP → 已授权应用」显示连接及到期、最近使用时间。授权有效期为 30 天。在此断开连接会立即停用访问令牌和刷新令牌，已经接受的生成及其网页对话会保留。重新授权会建立一个新连接。网页登录退出与 MCP 授权是独立的操作。

## 创建与管理密钥

1. 登录网页，打开「设置 → MCP」。
2. 点击「创建 API 密钥」，填写用途名称，例如“本机自动化”。
3. 复制新密钥并妥善保存。完整值只显示一次，关闭窗口后无法再次读取。
4. 客户端使用页面显示的 MCP 接口地址，并设置 `Authorization: Bearer <密钥>`。

列表显示名称、脱敏 Key、创建日期与最近使用日期；不显示 Tracking ID。支持重命名和删除，重命名不会改变密钥。删除需确认，随后立即拒绝该密钥的新请求。已经接受的后台生成和网页中的普通对话保留；停止生成应调用取消工具。

最近使用时间只在成功认证后更新，同一密钥最多每小时持久化一次，因此属于近似记录。首次使用前显示“未使用”。这不是计费日志，也不会因状态查询不断产生数据库写入。

每个集成应使用独立密钥。它可以发现模型、创建普通对话、继续和读取自己创建的任务、取消自己的生成；不能读取其他密钥或网页创建的历史，不能获取供应商密钥或管理网页设置。新密钥不继承被删除密钥的任务权限。

服务端只保存密钥哈希与列表元数据，前端不把完整密钥写入 localStorage、IndexedDB 或查询缓存。供应商 API 密钥不能代替 MCP 密钥。不要将密钥放在 URL、聊天正文或公开仓库中。

## 客户端连接

连接参数为：

```json
{
  "url": "https://chat.example.com/mcp",
  "headers": {
    "Authorization": "Bearer <刚创建的 EverChat MCP 密钥>"
  }
}
```

这是 API Key 的连接参数示例。具体外层配置按客户端文档填写。使用 OAuth 时只填写接口地址，并完成浏览器授权。

## 工具与帮助

| 工具                           | 用途                                                                                         |
| ------------------------------ | -------------------------------------------------------------------------------------------- |
| `everchat_help`                | 获取简洁用法、注意事项和示例；支持批量查询工具，默认不返回完整 schema                        |
| `everchat_models_list`         | 列出可调用模型、能力和预设，支持 `query` 过滤；不返回供应商端点、密钥或系统提示词内容        |
| `everchat_chat`                | 新建对话提问，支持内联小文本 `documents`、按 `conversationRef` 恢复讨论及讨论来源引用        |
| `everchat_run_get`             | 等待同一任务（默认 30 秒、最大 120 秒）、按 `maxOutputChars` 读取正文和可选思考内容          |
| `everchat_run_cancel`          | 停止自己的任务并返回精简取消结果；保留已生成内容，重复取消不会新增任务                       |
| `everchat_run_context_get`     | 分页读取自己任务的输入回执、来源、排除清单及可读取的逻辑文本                                 |
| `everchat_run_usage_get`       | 按模型步骤分页读取 Token 依据、价格快照元数据与费用估计                                      |
| `everchat_conversations_list`  | 按近期更新分页发现当前 Key 获授权的正常对话，支持标题 `query` 与 `limit`                     |
| `everchat_conversation_read`   | 发现分支 head，支持 `branch: "latest_completed"`，逐页读取结构化记录并返回可复用 `sourceRef` |
| `everchat_conversation_export` | 按 `headId` 或 `branch` 逐页导出指定轮次范围的 Markdown，使用更大默认页预算                  |
| `everchat_attachments_prepare` | 批量登记并签发固定租约的 R2 PUT 地址                                                         |
| `everchat_attachments_put`     | 用实际 UTF-8 文本或 base64 保存小文件                                                        |
| `everchat_attachments_get`     | 查询文件元数据、文本预览和剩余上传地址                                                       |
| `everchat_attachments_delete`  | 删除未使用的文件；已进入消息的文件受保护                                                     |

初次接入可调用 `everchat_help({})` 查看简洁说明，或用 `everchat_help({ "tools": ["everchat_chat", "everchat_run_get"] })` 一次查询多个工具；仅在需要时设置 `includeSchemas: true` 获取完整输入 schema。帮助只返回静态用法并附带[权威文档](https://github.com/Wybxc/EverChat/blob/main/docs/features/mcp.md)，与其他工具一样需要有效的 MCP 凭据。已经连接的客户端需刷新工具列表或重新连接，才能发现最新工具定义。

存在默认模型时可以直接提问；需要选择特定模型时再调用 `everchat_models_list`（可用 `query` 过滤，`includeDetails: true` 返回附件限制等低频配置），使用返回的精确 `modelRef`，避免同名模型产生歧义。首次提问示例为工具 arguments，不是完整 JSON-RPC 请求：

```json
{
  "requestId": "b60fbbac-edcf-43c6-9bf1-d1f1881ab2d5",
  "modelRef": "<模型列表返回的 ref>",
  "prompt": "请给出三项实施建议。",
  "waitMs": 10000
}
```

如果返回 `accepted` 或 `running`，保存 `runRef`，调用查询工具：

```json
{
  "runRef": "<上一步返回的 runRef>",
  "waitMs": 10000,
  "includeReasoning": true
}
```

`chat.waitMs` 默认为 10 秒，范围为 0–20 秒；`run_get.waitMs` 默认为 30 秒，范围为 0–120 秒（宿主工具超时可能更短）。使用 `waitMs: 0` 提交后可以先做其他工作，再用 `run_get` 等待并读取结果。等待到期、MCP 连接断开或宿主取消等待不会终止后台生成。调用方不要无间隔轮询。

终态包含 `completed`、`interrupted`、`failed` 和 `cancelled`。供应商中断且部分回答已正式保留时，可以通过返回的 `continuation` 继续：

```json
{
  "requestId": "58141c29-555e-410c-9d01-a33ca5dceae2",
  "continuation": "<上一次回答返回的位置>",
  "prompt": "展开第二项。"
}
```

续聊未指定模型时继承上次调用；显式指定 `modelRef` 可切换模型。预设／系统提示词、推理强度、Temperature、Top P、上下文预算、输出预算与联网开关均有统一可选参数，完整字段以客户端发现的工具 schema 为准。`presetId` 与 `systemPrompt` 互斥。`webSearch: true` 同时开启现有网页搜索和读取工具，仍需部署者事先配置联网服务。

要把新增输出接在上次回答末尾，而非发送下一条普通提问，使用：

```json
{
  "requestId": "a12d7448-91e2-4155-b1b5-498f68ac064d",
  "continuation": "<来源回答返回的位置>",
  "continueAnswer": true,
  "waitMs": 10000
}
```

不附带 prompt、附件或讨论资料；服务端实际发送「继续」。来源必须已终止且有新增正文。`output` 返回拼接全文，`continuedFrom` 标明来源，新版本与来源共用原提问。之后正常续聊把它作为一条 assistant 历史消息。每次继续独立计费，返回的 `usage` 和输入回执只属于本次请求；历史阅读／导出的 `continuedFrom` 保留来源关系。`progress` 的正文和思考长度表示本次执行增量，输出分页偏移表示拼接全文。原回答的思考、工具调用和供应商签名不会作为新请求的工具历史重放。

小型 UTF-8 文本可以直接随聊天提交，`documents` 中的每项为 `{name, text, mediaType?, replaces?, versionNote?}`；`mediaType` 默认 `text/plain` 且必须是文本类型。内联文档始终以 `inline` 方式注入，单个最多 256 KiB、总正文最多 1 MiB；超出请使用 `attachments_put` 或 `attachments_prepare`。它们复用附件版本、`replaces` 替换和输入回执语义，使用原 `requestId` 与相同内容重试不会重复创建附件或生成；修改正文但复用 `requestId` 会被拒绝。`documents` 不能与 `discussion`、`uploadRef`、`attachments` 或 `continueAnswer` 组合。

每个聊天结果都返回 `conversationRef`。在新的宿主任务中，可以用 `conversationRef` 和可选 `branch: "latest_completed"` 恢复讨论，而无需保存上一轮的 `continuation`；已授权的对话（含网页追加内容）都可续聊。存在多条可续聊分支且未指定策略时返回 `BRANCH_AMBIGUOUS` 及候选分支；存在活跃生成时返回 `CONVERSATION_BUSY`；无合法位置时返回可操作错误。首次接受请求时固定实际续聊位置，同一 `requestId` 重放不会因分支变化而改绑。未提供 `modelRef` 时优先继承对应 MCP 请求的模型/设置，否则尝试继承目标消息的可用模型，再回退默认模型。精确 `continuation` 仍是已知位置时最直接的方式。

同一对话同时只允许一个生成，忙碌时明确报错。需要并行比较时，为不同请求创建独立对话。

## 重试、分页与错误

- `requestId` 是业务幂等键，独立于 MCP 请求 ID。传输失败或结果未知时，必须使用**原 requestId 和原参数**重试；仅等待时间可以改变。新 requestId 表示有意发起新模型调用，可能再次计费。
- 同密钥、同 ID、同参数返回原任务；参数不同返回 `IDEMPOTENCY_CONFLICT`。模型配置在接受时冻结，之后改设置不会改变原任务。
- 正文通过 `output.text` 返回。`maxOutputChars` 控制单次读取预算，默认 16,384、最大 65,536 UTF-16 单元；服务端按需跨内部 4,096 字符分块与续写段拼接。如果 `output.hasMore` 为 true，将 `output.nextCursor` 作为下一次查询的 `outputCursor`，逐页拼接至 false。完成状态不代表当前页已含全文。
- 运行中也可读取已持久化的内容。追上尾部时保存 `resumeCursor`，稍后从此处继续；`contentFinal` 表示是否还会追加。供应商替换先前文本时返回 `OUTPUT_CHANGED`，应丢弃该通道已拼接的内容并不带游标重读。查询不会强制保存实时尾部。
- 思考默认不返回。使用 `includeReasoning: true` 读取，并通过独立的 `reasoningCursor` 分页；同样受 `maxOutputChars` 预算约束，不拆开 Unicode 代理对、不截断总内容。
- `completion` 与分页独立：运行中为 `null`，终态的 `truncated: true` 表示供应商因长度结束。应先读完现有页面，再由调用方用新 `requestId`、明确 `continuation` 和 `continueAnswer: true` 请求继续生成。断流、取消和未知结束原因不会冒充长度截断。
- `progress` 返回可观测阶段、时间与持久化长度。可区分尚未认领、准备输入、等待供应商、生成、等待工具及最终保存；思考已输出而正文为空也可辨认。`stale` 只提示一分钟未观察到业务进展，不等于失败，不会自动取消或另起计费调用。旧记录没有回填的进展数据时为 `null`。查询不产生 SQL 心跳，`pollAfterMs` 提供建议等待时间。
- 默认运行结果只返回精简的进度阶段与用量汇总（`inputTokens`/`outputTokens`/`totalTokens`/`completeness`/`finalized`），不返回完整输入回执、供应商响应诊断或用量 `dimensions`；这些详情通过 `everchat_run_context_get` 与 `everchat_run_usage_get` 按需读取。用量字段缺失时显式返回 `null`，真实零保留；未知用量或价格不能解释为零。阻断或异常时可携带可选 `hint` 给出恢复动作。
- 错误提供稳定 code、stage、retryable、可用 HTTP 状态和可选 hint；不返回可能泄漏凭据的原始供应商响应。`OUTCOME_UNKNOWN` 表示结果未确认，不代表供应商未收到请求，不能擅自换 ID 重试。
- 取消接口返回 `status`、任务/对话引用、`cancellation` 结果和后续提示，不重复返回完整运行状态或正文；需要保留的部分正文再调用 `everchat_run_get`。

不提供其他 MCP Server 递归调用或临时调用模式。

## 文件与版本

二进制文件使用 `everchat_attachments_prepare → R2 PUT → everchat_chat`，没有确认步骤。批次超过 16 项时用 `everchat_attachments_get`、原 `uploadRef`、`view: "uploads"` 和游标签发后续地址。请求只登记名称、MIME、大小、SHA-256 和用途，不接受本地路径代替文件字节。PUT 使用原地址与全部签名头，禁止重定向，不发送 EverChat Key 或 Cookie。原文件接收时检查大小与 MIME；生成加载材料时才验证实际输入摘要，不把 HEAD 当作完整性证明。

小文件可用 `everchat_attachments_put` 直接提交 `text` 或 canonical padded `dataBase64`，整个 MCP 请求最多 2 MiB。`.typ` 作为 UTF-8 文本，不编译、不跟随 include。PDF 由客户端使用支持的 PDF.js 提取，原文件和派生文本流分别 PUT；页码选区在 `attachments[].selection.pageRanges` 中指定，页码从 1 开始且包含两端。`ranges` 为 UTF-16 左闭右开位置，两种选区互斥。

首次上传批次创建普通空对话；随后聊天使用原 `uploadRef`，明确列出要激活的 `attachments`。空 prompt 仅在有附件时允许。续聊上传必须使用相同的精确 continuation。上传批次与聊天分别由 `uploadId`、`requestId` 幂等控制，重试保留原 ID 与参数；根批次不能绑定第二个聊天 requestId。

每份文件返回不可变 `attachmentRef`、逻辑 `documentRef`、版本 `versionRef`、原始哈希与解析后的文本哈希。默认同名文件独立；新版本上传时传 `replaces: <旧 attachmentRef>` 建立同一资料身份。调用聊天时：

- `reuse`：沿用指定版本；与当前活动版本冲突时要求明确选择。
- `replace`：替换当前分支的旧材料块。旧消息、输入回执与兄弟分支保留。
- `include_both`：有意同时使用多个版本。

材料绑定独立于历史后缀与摘要，激活的文件仍计入每次输入预算；装不下会明确拒绝，不静默截断。换版会停用基于被替换版本的旧摘要，也不会因此自动重新压缩。旧回答里的旧稿结论仍可能在历史中，换版不等于删除那些讨论。排除清单包含旧文件版本与哈希，不将其误算为整条消息被省略。

`get` 的默认元数据视图只检查状态；不接收、不解析，也不发模型请求。文本视图按 UTF-8 字节分页。原文件下载为 `/mcp/attachments/<attachmentRef>`，使用创建附件的同一连接的 Bearer 凭据。连接撤销后拒绝新访问，已签发的 PUT 地址在固定租约到期时失效。

本地辅助程序读取清单中的文件，计算哈希并完成批量 PUT，PDF 也在本机提取：

```sh
pnpm exec tsx scripts/mcp/upload.ts /private/tmp/files.json /private/tmp/upload-state.json
```

密钥用 `EVERCHAT_API_KEY` 环境变量提供，接口用 `EVERCHAT_MCP_URL` 指定。清单形如 `{"files":[{"path":"/absolute/1021.typ"}]}`，续聊可加 `continuation`，文件可加 `replaces`／`versionNote`。状态文件只保存固定身份与元数据；失败后用相同清单与状态路径重试。换内容应显式选新状态路径。程序输出 refs，不输出正文、密钥或签名地址；再将 refs 交给聊天工具。不要将本机状态文件提交到仓库。

## 独立提案与审查

`everchat_chat.discussion` 新建正常对话，与 `continuation`、`uploadRef`、`attachments` 互斥。`mode: "independent"` 只加入明确的用户背景消息与已解析文本文件；`mode: "review"` 再加入明确的目标回答。两者都不继承来源父链、思考、工具资料或派生摘要。

普通来源引用使用服务端生成的 `sourceRef`：聊天终态的 `sources.prompt`／`sources.answer` 或 `everchat_conversation_read` 的 message 记录会直接返回。讨论参数使用 `{sourceRef}`，需要片段时增加 UTF-16 左闭右开 `range`；审查 `targets` 另可带 `claimId`。服务端负责校验版本、读取正文并计算摘要和选区引文，不再要求调用方自行拼接正文或计算 SHA-256。版本或范围不符时在发模型请求前拒绝。背景只能引用完成的用户消息；targets 只能引用完成的回答；全部来源都须获当前 Key 授权。

文件背景由 `discussion.files` 的精确 attachmentRefs 指定，必须已解析。所选正文、版本、出处与白名单策略一次性保存为可见的用户资料消息，随后可正常续聊、复制、备份、读取与导出。当前实现将跨对话背景保存为文本快照，受消息行和上下文预算约束；不跨对话复用二进制图片，也不复制整个对话。服务端只能保证来源选择与引用一致，不能证明材料语义上独立或审查结论正确。

## 输入回执与用量明细

`context` 摘要给出所选／省略／摘要覆盖的数量、实际估算方法与回执状态。`pending` 尚未完成最终组装；`assembled` 已在发送边界组装并保存依据；`submission_attempted` 已尝试发出请求。这些均不证明供应商完整接收或模型理解。历史请求没有回执时为 `unavailable`，不根据当前配置重建。

`providerResponse` 单独返回供应商实际报告的响应 ID、模型 ID 与时间（可得时）；不作为资料完整送达的证明。回执的生成参数标记 `parameterEvidence: "application_requested"`，表示应用请求的参数；供应商仍可能忽略不支持的设置，不能把配置值当成供应商已接受的事实。

`everchat_run_context_get` 默认读取首个步骤的 manifest，按 `nextCursor` 遍历；后续工具步骤以 `previousStepId` 引用前一步，只记录新的工具资料。用 `view: "exclusions"` 查看省略和摘要覆盖的消息 ID；用 `view: "text"`、`step` 和 manifest 的 `item` 读取逻辑文本。过大元数据在清单中标为 `details: "metadata_view"`，用 `view: "metadata"` 分页拼接完整 JSON；`textUnit` 标记游标位置的单位。普通消息、摘要包装和应用生成文本按当时依据还原，删除的来源返回 `content_unavailable`。系统提示词默认 `redacted`；网页所有者可在创建／编辑 Key 时授权读取有效提示词，只有授权后新请求保存全文，关闭权限立即拒绝继续读取，历史请求不回填。新请求的文档输入保存按文件／选区去重的私有快照，`view: "text"` 返回当时实际注入的逻辑文本（`textUnit: "utf8_bytes"`）；每页有界 R2 Range 读取，不重新加载全文或重算 Token。来源或快照已删除时返回 `content_unavailable`，读取时不回填。图片返回校验元数据，不返回 base64。工具内容为 `scope: "public_projection"`，不含供应商私有思考签名或加密续接。请求指纹不附带 HTTP 正文、鉴权头或 base64。

`everchat_run_usage_get` 复用账本，按模型步骤分页；`scope: "answer_model_steps"` 不含自动标题、摘要和网页服务费用。`pending_accounting` 表示账本尚未追上任务，查询不会补算或改变价格。费用以十进制币种字符串返回，基于当时价格快照，属于估算；不把不同币种相加。用 `view: "costs"` 按币种精确汇总所有模型步骤，联网搜索／读取费用单列且不计入回答模型费用；自动标题与摘要因属于其他任务而明确列为排除项。未完全定价时 `amount` 为 null、`knownSubtotal` 保留已知金额，账本变化后费用分页需重新读取。

## 讨论记录与导出

Key 创建的对话会登记显式读取授权，包含以后在该对话中通过网页追加的消息。其他 Key 及网页独立创建的对话默认不可见；知道 ID、URL 或 ref 不会取得授权。撤销 Key 后拒绝后续读取，已经下载的内容无法远程撤回。存量授权只在离线迁移中从无歧义的 MCP 创建记录建立。

先调用 `everchat_conversations_list` 取得 `conversationRef`（支持 `query` 标题过滤、`limit` 与近期更新排序）；调用 `everchat_conversation_read` 并指定 `view: "branches"` 发现分支，再用明确的 `headId` 或 `branch: "latest_completed"` 读取。结果按照提问／回答轮次排列，摘要作为有覆盖边界的附加记录，兄弟分支不混入。长正文、可选思考、附件 JSON 元数据、摘要覆盖列表及可选公开工具资料均可跨页；按 messageId 和通道合并片段，游标保持不透明。

读取固定对话 revision 和 epoch，任意并发修改均保守返回 `SNAPSHOT_CHANGED`，需丢弃旧分页并重新开始。默认拒绝仍在生成的分支；显式 `includeActive: true` 时返回持久化片段并标记 `partial`。不会强刷生成缓冲或为读取调用模型。

`everchat_conversation_export` 使用同样的 head／branch 与读取参数，支持 `fromRound`／`toRound`，默认使用更大的单页预算（65,536，可由 `maxOutputChars` 调整）以减少分页。逐页拼接 `text` 即为 Markdown，保留模型、时间、消息与分支引用、附件版本和摘要边界；不附带原文件、base64、预签名 URL 或供应商私有续接资料。数据变化时也须重新导出，不能继续拼接旧快照。

`progress.firstContentAt` 和 `lastContentAt` 是持久检查点观察到内容的时间，包含缓冲等待；实际网络首输出时间由既有生成计时单独记录。

## 部署与存储

Cloudflare Access 保护 `/api` 和 `/auth`，包括浏览器同意页 `/auth/mcp/authorize`。将 `/mcp`、`/mcp/*`、`/.well-known/oauth-protected-resource/mcp` 和 `/.well-known/oauth-authorization-server` 直接交给 Worker。Worker 对资源请求校验 Bearer 凭据，在 `/mcp/oauth/token` 校验授权码或刷新令牌。

无凭据和失效凭据都会收到指向 OAuth 元数据的 401 响应。元数据、令牌端点和浏览器授权走各自的路由。MCP 和附件下载接受同源浏览器请求及没有 Origin 的原生客户端请求。OAuth 状态使用现有 Library Durable Object 的 SQLite 键值存储，升级本功能无需转换对话或密钥数据。

可选服务端变量：

| 变量                 | 作用                                                                                |
| -------------------- | ----------------------------------------------------------------------------------- |
| `MCP_DEFAULT_MODEL`  | 模型目录中返回的精确 ref；配置后首次提问可省略 modelRef，不跟随网页输入框的临时选择 |
| `MCP_ALLOWED_MODELS` | 允许调用的模型 ref 的 JSON 数组；未设置时允许已启用且有凭据的模型                   |
| `MCP_OAUTH_ENABLED`  | 设为 `0` 时关闭 OAuth。设置有效 `APP_ORIGIN` 的部署默认开放 OAuth                   |

当前实现要求 Conversation／Library 存储版本 6，新增紧凑的生成进展记录；正式站点仍以实际部署版本为准。答案继续只保存在普通消息和既有内容分块中。UsageStore／ShareStore 的版本不变。既有部署必须先按[离线迁移流程](../operations/offline-storage-migration.md)完成备份、转换、写回和校验，再部署新业务代码；运行时不会自动升级旧库。旧记录不伪造进展时间。

设计、范围和待验收边界见 [MCP 计划](../plans/everchat-mcp-server-plan.md)。

实际输入回执、运行进展、完整分支读取／导出、附件版本及独立提案／审查的设计背景见[上下文可见性与讨论记录改进计划](../plans/mcp-discussion-observability-plan.md)。

## 文本附件按需读取

`everchat_chat.attachments[]` 可设置 `inputMode: "auto" | "inline" | "on_demand"`，默认自动。大文本自动改为文件清单与模型侧读取工具；明确全文则继续受模型上下文和整包工作集约束。已知不支持工具的模型拒绝显式按需。网页搜索关闭也可使用附件工具。

HTML、SVG、未知后缀等 UTF-8 文本沿用原有批量签发、上传、调用流程，无需增加确认步骤；原始 MIME 与规范处理类型分别记录。模型侧提供 `attachment_info`、`attachment_read`、`attachment_search`，不是新增的对外 MCP 工具。`everchat_help` 包含行为说明。

输入回执的附件项使用 `delivery: "manifest_only"`、`contentRead: false` 标记仅提交清单。`view: "text"` 可读取当时清单；读取后续模型步骤的 tool 项可核对真正返回和提交的片段、范围与哈希。必须跟随 `nextCursor` 遍历所有步骤，不能只读取第一步就判断工具没有返回内容。
