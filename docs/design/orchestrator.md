# Ragent 设计：编排 agent + worker

> 已被 [`team.md`](team.md) 取代。这里描述的部分在新的跑稳之前仍在运行。

> 状态：草案 · 2026-12-18
> 这一页取代 [engineer-colleague.md](engineer-colleague.md) 里“用户管理对话”的使用模型。那边做好的对话引擎（会话续接、工位、推送开 PR、实时进展）原样保留，作为这里的 worker。

## 1. 目标

**任何信号进来，编排 agent 决定怎么办，指挥 worker 去做，结果回到你。你不用管理会话。**

- 编排 agent 和 worker 都是 Claude Code 会话。判断“这件事归谁、要不要新开、先回答还是先派活”，交给编排 agent 自己，不写分拣代码，也不造状态协议。
- Ragent 只做“管道”：把信号送进去、把结果送回来、提供指挥 worker 的工具、让会话断了能续上。

## 2. 结构

```
任何信号 ──► 编排 agent（一个长期存在的 Claude Code 会话）
                │  自己判断：直接回答 / 交给哪个 worker / 新开一个 worker
                ├──► worker A（Claude Code 会话，在某个仓库的工位里干活）
                ├──► worker B
                └──► …
           worker 每一轮结束（或失败）──► 作为新信号回到编排 agent ──► 它决定下一步，并回复你
```

## 3. 两种角色

**编排 agent**
- 全局只有一个，是一个可续接的 Claude Code 会话。工作目录是 `/workspace/.ragent/orchestrator/`，能读整个 `/workspace`。
- 每一轮都很短：判断、派活、汇报。**它不直接改仓库**，要改代码就交给 worker。这样它总能及时响应新消息。
- **只有它跟你说话。** 没什么要告诉你时，它可以不出声：最终回复以 `[silent]` 开头就不显示。
- 它知道你是谁：同事的名字、性格和你确认过的记忆，都会给它。
- 每一轮的提示里都附上当前所有 worker 的简表（编号、仓库、状态、最后一句话），它不用每次都去查。

**worker**
- 就是现有的对话：在仓库的工位里干活，会话可续接，有提交就推送并开 PR。
- 可以没有仓库：比如“看看服务器上那个服务为什么挂了”，这时它在一个临时目录里干活，没有 git 交付。
- 编排 agent 派来的 worker，回复只交给编排 agent，**不发到 GitHub**。
- 从 GitHub 来的 worker（issue 打标签、`/ragent`、Probe、CI）保持现在的行为：照常在 GitHub 上回复，同时也通知编排 agent。

## 4. 信号往哪里去

| 信号 | 送到 |
|---|---|
| 你的消息（目前是 Web 上的聊天框；以后可以接其他渠道） | 编排 agent |
| worker 每一轮结束的回复，或失败 | 编排 agent（标明是哪个 worker） |
| GitHub：issue 打标签、`/ragent` 评论、Probe 的验收结果 | 对应的 worker（和现在一样），它的回复再送到编排 agent |

编排 agent 忙的时候，新信号先排队，等它这一轮结束后一起交给它。

## 5. 编排 agent 的工具

它通过 Bash 调用命令行。你在终端里也能用同样的命令：

| 命令 | 作用 |
|---|---|
| `ragent worker start [owner/repo] "任务"` | 新开一个 worker，返回编号 |
| `ragent worker send <编号> "消息"` | 给某个 worker 补充指令；它在忙就排队，等这一轮结束后处理 |
| `ragent worker ls` | 列出所有 worker：编号、仓库、状态、最后一句话 |
| `ragent worker log <编号>` | 看某个 worker 的最近消息和它在做什么 |
| `ragent worker stop <编号>` | 叫停：正在跑的这一轮结束后不再继续 |

这组接口只对编排 agent 开放：只接受本机请求，并且要带上一个每次启动时随机生成、只放进编排 agent 环境里的口令。worker 拿不到这个口令。不过 agent 都以同一个系统用户运行，所以这不是硬边界，和之前一样。

## 6. 你看到的界面

- **Web 首页是一个聊天框**：只有你和编排 agent 的对话。它正在忙什么，以实时动态显示。
- **“Workers”页面**：就是现在的对话列表和详情，想看细节时再去看。
- **Claude 没登录时**：编排 agent 这一轮会失败，聊天框里会直接告诉你原因，以及怎么登录（第一版：在终端运行 `claude` 登录）。

## 7. 和现有代码的关系

| 部分 | 处理 |
|---|---|
| 对话引擎（会话续接、工位、环境配置、推送开 PR、实时进展、接手） | **原样复用**，作为 worker |
| GitHub 入口（issue 标签、`/ragent`、Probe） | **保留**，worker 的回复额外通知编排 agent |
| 同事身份、个人记忆 | **保留**，交给编排 agent |
| 工作笔记、状态、唤醒 | **保留**在 worker 上，不再扩展 |
| 编排 agent 会话、`ragent worker` 命令和接口、worker → 编排 agent 的通知、聊天首页 | **新做** |

## 8. 第一版不做

- 其他聊天渠道（飞书、Telegram 等）：入口不重要，核心跑通后再接。
- 在聊天里直接完成 Claude 登录。
- 打断一个正在运行的 worker：新指令要等它这一轮结束。
- worker 和编排 agent 之间的硬隔离。

## 9. 验收场景

1. 发“给 o/r 加一个 X”：编排 agent 回复已经交给 worker；worker 开出 PR；编排 agent 把 PR 链接汇报给你。
2. 问一个问题：编排 agent 直接回答，不开 worker。
3. worker 还在做时，发“顺便把 Y 也改了”：编排 agent 把它转给那个 worker，而不是新开一个。
4. 两件互不相关的事同时进行，各自汇报。
5. 一个 issue 打上标签：worker 照常在 GitHub 上回复，编排 agent 也知道了这件事。
6. Claude 没登录：聊天框里说明原因和登录方法。

## 10. 实现情况（第一版）

已实现，六个验收场景都有端到端测试（`backend/test/conversations.e2e.test.js` 的 “the orchestrator directs workers”）。落地时的具体做法：

- 编排 agent 是一个 `kind: 'orchestrator'` 的会话，工作目录 `/workspace/.ragent/orchestrator/`。它的回合走自己的通道，不占 `RAGENT_CONCURRENCY` 的名额。
- worker 的回合（`runTurn`）和编排 agent 的回合共用 `runSession()`：会话参数、旧 CLI 的退路、会话丢失后重建、实时活动都在这里。
- 编排 agent 开的 worker：有仓库时分支是 `ragent/w-<id 前 8 位>`，回复只留在 Ragent 里，有提交就开 PR；没有仓库时在 `/workspace/.ragent/scratch/<id>/` 里干活，不推送任何东西。
- 接口是 `/api/orch/workers*`，只接受本机请求，并且要带每次启动随机生成的令牌（`x-ragent-token`）。这个令牌只放进编排 agent 的环境变量。命令是 `ragent worker start|send|ls|log|stop`。
- 每个 worker 回合结束（或失败）后，结果以 `[worker <id> · <位置> · <状态>] …` 的形式写进编排 agent 的会话，由它决定要不要告诉你。以 `[silent]` 开头的回复不显示。
- 聊天接口是 `GET/POST /api/chat`，和网页其他接口一样拒绝 agent 的请求，写入只收 JSON。网页首页就是聊天，worker 列在旁边。
- worker 只能开在 Ragent 已经在管的仓库上（`agents.json` 里登记的，或已有会话的）。worker 的结果可能引用任何人的评论，不能让这些文字把带推送权限的 worker 指到新仓库上；新仓库由你在终端里接入。这只是一道软限制：所有 agent 都以同一个系统用户运行，缓存仓库的 remote 里存着 GitHub 令牌，一个执意绕过的 agent（例如不带仓库的 worker）能读到它。真正的边界要靠让 agent 以单独的系统用户运行，和现有的信任模型一致（只管理你自己的私有仓库、issue 作者可信）。
- 防止编排 agent 和 worker 无休止地互相驱动：从你上次在聊天里说话起，编排 agent 最多启动或指挥 worker `RAGENT_ORCH_MAX_ACTIONS` 次（默认 30），超过后必须先问你。
- 编排 agent 只有一个会话，所有消息和 worker 结果都进它。每 `RAGENT_ORCH_SESSION_TURNS` 轮（默认 150）换一个新会话，并带上最近的历史；会话超出上下文长度时也会这样处理（worker 同理）。
- 回答问题时，编排 agent 用 git 读缓存仓库（它们没有检出文件），不改动它们；没有缓存或需要深入探索时就开 worker。
- 编排 agent 失败时，这一轮收到的东西（包括 worker 的结果）都保持“未处理”，下一轮会重新拿到，不会丢。临时错误会自动重试（最多 3 次，间隔 `RAGENT_ORCH_RETRY_SEC`，默认 30 秒）；没登录则等你登录后再发任意一条消息。聊天里会出现一条提示，同一个问题只提示一次。这条提示不算新消息，不会触发新的回合，所以不会循环。

## 11. 之后的调整

- **删除 `.ragent/desk.json`。** 原来的做法是：worker 在仓库里提议一个配置文件，告诉服务器怎么装依赖、怎么跑测试。真实模拟里，多个 worker 并行时每个 PR 都带了一份。从第一性原理看，这是让 worker 为了 Ragent 自己的方便去改用户的仓库，属于任务之外的副作用。真实的同事会自己摸清怎么装、怎么测，然后记住，不会为此给项目提 PR。所以现在由同事自己摸清，记在项目笔记里；工位本来就会保留装好的依赖。没有项目在用这个文件，所以直接删除，不做兼容。
- **worker 标题。** 编排 agent 启动 worker 时用 `--title` 起一个短标题，它就是 PR 标题。没给标题时，取任务第一行，在单词边界截断。
- **回复语言。** worker 用提问者的语言回复（中文 issue 用中文回复）；代码和提交信息仍按仓库的惯例写。
