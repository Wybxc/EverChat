# 供应商工具

在聊天输入栏打开「供应商工具」，按供应商连接和模型单独启用所需工具。设置随对话保存。模型决定是否调用已启用的工具，执行记录和可公开的引用显示在回答下方。

| 接口                        | 工具                                                                       |
| --------------------------- | -------------------------------------------------------------------------- |
| OpenAI Responses            | 联网搜索、文件检索、代码解释器、图像生成、托管 Shell                       |
| Anthropic Messages          | 联网搜索、读取网页、代码执行、顾问、工具搜索                               |
| Gemini GenerateContent      | Google 搜索、URL Context、文件检索、代码执行                               |
| DeepSeek                    | DeepSeek Flash 的原生搜索与读取网页，DeepSeek V4 Pro 的 Responses 联网搜索 |
| OpenRouter Chat Completions | OpenRouter 联网搜索与读取网页                                              |

EverChat 按供应商地址、接口和模型提供目录。刷新 Claude 模型列表时，目录会优先采用供应商返回的服务端工具能力。配置自建兼容网关时，目录不会自动继承上游的原生工具。可用性仍受账号权限和服务端限制影响。文件检索可以从当前连接的检索库目录选取最多两个库，也可以输入库 ID。

如果已知接口上的联网工具缺少模型能力信息，可点「测试」发送一次简短请求。只有观察到对应工具执行完成才会启用。换接口或密钥后须重新测试。

图像生成显示一张流式预览，并在完成后保留可下载的最终图片。代码执行返回的文件和图片随回答保存，可从原对话和备份中取回。单个产物最多 8 MiB。

开启聊天输入栏的「联网搜索」后，EverChat 优先启用当前模型可用的原生网页搜索和读取工具。原生工具不可用或与当前会话的工具配置不兼容时，使用「联网」设置中配置的服务。一次发送使用一种联网方式，原生调用按供应商用量计费。Claude 可以在使用供应商工具的同时调用 EverChat 附件工具。供应商暂停时，EverChat 续接已确认的模型轮次，最多续接三次。

在「设置 → Apps」可添加 Streamable HTTP 服务。管理页集中配置名称、用途描述、地址和认证方式：无需认证、静态 Bearer 令牌或 OAuth 2.0。OAuth 支持受保护资源与授权服务器元数据发现、动态客户端注册、授权码 + PKCE、令牌自动刷新、重新授权和断开连接（尽力调用 RFC 7009 撤销端点）。Access token、refresh token 和客户端注册信息只保存在 Library Durable Object 中，不返回浏览器、工具结果或模型上下文；公开状态只显示未连接、已连接或需要重新连接。保存后自动发现工具目录并缓存；调用方式分为「自动发现」「仅显式调用」和「禁用（保留连接）」，操作权限分为「每次询问」「自动允许服务端声明的只读工具」和「自动允许所有操作」。旧的对话级连接管理已移除，现有对话通过停机离线迁移保留原来的固定工具白名单，并在用户主动点击「切换到 Apps 策略」前不会获得全局 App。

新应用默认把执行方设为「自动（优先 EverChat）」：只有当模型是受支持的官方供应商、应用不需要任何凭据（因此没有 Token 委托）、工具目录在新鲜缓存中且不超过 8 个、权限策略不需要逐次审批时，本轮才把固定工具子集交给 Provider Hosted；其他情况自动留在 EverChat。已有应用保留原来的显式执行方。EverChat 执行时，模型只看到有界的 App 清单和 `mcp_discover` / `mcp_call` 两个通用工具；`mcp_discover` 先做跨全部应用的统一关键词排序，返回最多 8 条不含 Schema 的工具摘要和分页游标，再用精确的 `{ app, tool }` 查询获取该工具的完整 `inputSchema`，`mcp_call` 按 App、工具和参数执行。不会把全部工具定义注入普通聊天，也不使用向量检索或独立路由模型。Bearer 与 OAuth 访问令牌只发送给保存的远程 MCP 地址及对应认证服务器；工具内容属于不可信资料。输入栏的 Apps 选择器和消息上的应用引用会以结构化 `appRefs` 记录，不会通过解析普通 `@` 文本猜测权限。

权限值是**默认审批策略**，不是技术上的访问范围：服务端 `readOnlyHint` 只作为提示，`ask` 下所有工具都需要确认，`read-only` 仅自动允许声明为只读的工具，`allow-all` 才自动允许全部工具；单工具长期授权可以覆盖默认策略。审批卡可保存按工具、定义指纹和连接 revision 绑定的长期授权。审批决定先在 Conversation 的工具日志中持久化，再幂等写入 Library 的长期授权；写入失败不会回滚或丢失单次批准。调用授权绑定目标工具的 `definitionHash`、App revision 和 `policyHash`，不要求整个工具目录保持不变；无关工具变化不会使正在审批或已批准的目标工具失效。EverChat 的生成阶段只做纯选择与本地解析，不访问远程目录，目录刷新推迟到实际的 `mcp_discover` 或 `mcp_call`；显式 Provider Hosted 仍需在生成前固定工具子集。

高级设置可把某个 App 改为供应商托管：必须预先固定工具子集并明确同意把 MCP 凭据发送给模型供应商。OpenAI Responses 仍通过托管审批逐次确认；Claude 托管仅支持自动允许策略（`allow-all`，或 `read-only` 且所选工具全部声明只读）。这些差异由共享的 Executor 能力描述（审批粒度、是否动态发现、是否需要委托凭据）驱动；比策略更严格且仍安全的审批降级会在设置中说明，不能实现的策略则拒绝配置。供应商能力、权限模式或连接凭据变化后会在提交时重新校验。选择 `auto` 执行且兼容的自动应用被模型跳过时不会阻断普通聊天；由对话显式开启或本轮 `@App` 提及的不可用、不兼容应用会明确报错并保留用户选择，而不是静默移除。[OpenAI MCP](https://developers.openai.com/api/docs/guides/tools-connectors-mcp) · [Claude MCP](https://platform.claude.com/docs/en/agents-and-tools/mcp-connector)

用量详情显示供应商报告或流中观察到的调用。模型价格和已知的独立工具费分别计量。Google 分层计费、OpenRouter 搜索引擎费率和沙箱运行时长没有可通用的换算规则，界面将相应估算标为部分计价。

供应商协议见 [OpenAI](https://developers.openai.com/api/docs/guides/tools)、[Anthropic](https://platform.claude.com/docs/en/agents-and-tools/tool-use/server-tools)、[Gemini](https://aistudio.google.com/docs/tool-combination)、[DeepSeek](https://api-docs.deepseek.com/guides/web_tools/)、[OpenRouter](https://openrouter.ai/docs/guides/features/server-tools/overview)。价格参考见 [OpenAI](https://developers.openai.com/api/docs/pricing)、[Anthropic](https://platform.claude.com/docs/en/about-claude/pricing)、[DeepSeek](https://api-docs.deepseek.com/quick_start/pricing/)。
