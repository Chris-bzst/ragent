# Ragent 设计：同一种 Agent 组成的树

> 取代 `orchestrator.md` 里"编排 agent + worker"的两种角色，也取代 `closed-loop.md`（PR #16，已关闭，没有合并）。

## 1. 原则

1. **Ragent 服务器只提供环境，决策都由 Agent 做。** 服务器负责运行 Agent、投递信号、提供时钟、工作副本、工具和权限。至于做什么、交给谁、什么时候做，由 Agent 决定。
2. **每个 Agent 都一样。** 每个 Agent 都是一个 Claude Code 会话，有自己的收件箱，用同一套工具。根 Agent 只是这棵树的根：它是唯一和你对话的那个。
3. **职责靠认领。** 一个 Agent 认领了某件事（比如 PR #3），之后关于这件事的信号就直接进它的收件箱，不必每次都经过上级。
4. **Agent 可以主动做事。** 它给自己设提醒，到时候醒来做事，不只是等外部信号。

## 2. 概念

| 概念 | 含义 |
|---|---|
| Agent | 一个 Claude Code 会话，加上它的收件箱、工作副本（可选）、上级和下级 |
| 根 Agent | 树的根，唯一和你对话的 Agent，也接收没人认领的信号 |
| 子 Agent | 由某个 Agent 创建，干完一件事后把结果交给上级。在它自己的下级面前，它就是主 Agent |
| 收件箱 | Agent 的消息。收件箱里有新消息时，环境就让这个 Agent 跑一轮 |
| 信号 | 进收件箱的东西：你的话、GitHub 事件、到点的提醒、下级的结果、上级的指示 |
| 认领 | "关于 `owner/repo#N` 的信号归我"，由 Agent 自己声明、自己放弃 |
| 提醒 | 一次性的（"10 分钟后"），或周期性的（"每天 9:00"）；到点时往设置它的那个 Agent 的收件箱里放一条消息 |

## 3. 环境提供什么

- **运行**：收件箱有新消息时让 Agent 跑一轮，会话可以续接；同一时刻最多同时运行 5 个 Agent，根 Agent 不占名额，它永远能及时回复你。
- **投递**：按第 5 节的规则，把信号放进正确的收件箱。
- **时钟**：保存各 Agent 设的提醒，到点投递，服务器重启后也不会丢。
- **工作副本**：涉及仓库的 Agent 有自己的工作副本（复用现在的工位），每个 Agent 一个分支；没有仓库的 Agent 用一个临时目录。两轮之间未提交的修改会保留下来。
- **工具和权限**：`git`、带令牌的 `gh`，以及第 4 节的 `ragent` 命令。
- **聊天界面**：你和根 Agent 的对话、整棵树的状态、每个 Agent 正在做什么。
- **记忆存储**：同事的身份和你的记忆仍由你确认后才写入（不变）。
- **边界**（见第 7 节）：谁的信号能进来，以及规模上限。

服务器**不再**做的事：
- 替 Agent 推送、开 PR；
- 解析 `/ragent`、根据 issue 标签直接启动工作；
- 跨仓库请求、开 issue 这类回复里的特殊块；
- 盯 PR。

## 4. Agent 的工具

每个 Agent 都有同一套命令（只能作用于自己和自己的下级）：

```
ragent spawn [owner/repo] --title "标题" "任务"   创建子 Agent，返回它的 id
ragent send <id> "消息"                           给自己的下级发消息（会唤醒它）
ragent ls                                         自己的下级（整棵子树）：id、位置、状态、标题
ragent log <id>                                   某个下级最近的消息和正在做的事
ragent stop <id>                                  停掉一个下级，连同它的子树
ragent claim owner/repo#N                         认领：关于这个 issue 或 PR 的信号以后直接给我
ragent unclaim owner/repo#N
ragent remind <时间> "原因"                        一次性提醒：10m、2h、明天 9:00、ISO 时间
ragent every "<cron>" "原因"                       周期提醒，最短间隔 10 分钟
ragent reminders / ragent cancel <提醒 id>
```

另外它们也有 `git` 和 `gh`：读写代码、推送、开 PR、看 CI 和日志、回复评论、合并。

- **结果怎么交上去**：非根 Agent 每一轮的最终回复，自动放进上级的收件箱。如果没什么值得说的，以 `[silent]` 开头即可。
- **根 Agent 的最终回复**显示在聊天里。

## 5. 信号投递规则

| 信号 | 投递给 |
|---|---|
| 你在聊天里说的话 | 根 Agent |
| GitHub 事件（issue、评论、PR、review、CI 结果、合并等），以及 Probe 的报告 | 认领了 `owner/repo#N` 的 Agent；没人认领就给根 Agent |
| 到点的提醒 | 设置它的那个 Agent |
| 下级的回复 | 它的上级 |
| 上级用 `ragent send` 发的消息 | 那个下级 |

- GitHub 事件以一句简短的摘要投递，带上链接（例如"PR #3 的 CI 跑完了：test 失败"），细节由 Agent 自己用 `gh` 去查。
- 一个 Agent 被停掉后，它认领的东西退回给它的上级。
- 没有配置 webhook 的仓库，Agent 用提醒自己定时去看（例如开完 PR 后 `ragent remind 10m "看 CI"`）。

## 6. 和你对话、合并

- 只有根 Agent 和你对话。下级遇到只有你能回答的问题，交给上级，逐级转达。
- 合并由 Agent 用 `gh pr merge` 完成，规则写在提示词里：只有你同意后才合并，同意由根 Agent 转达。这是软限制，和现在的信任模型一致：只管理你自己的仓库，初期给足权限。以后需要时，再加"点按钮确认"这种硬限制。

## 7. 边界（由环境执行）

- **信号来源**：只有仓库内部人员（OWNER/MEMBER/COLLABORATOR）的评论和 review 会进收件箱。机器人账号和 Ragent 自己的评论不进。
- **深度**：根是第 1 层，最多 3 层。第 3 层的 Agent 不能再创建子 Agent，`ragent spawn` 会被拒绝。
- **并发**：最多同时运行 5 个 Agent，多出来的排队；根 Agent 不占名额。
- **提醒**：周期提醒最短间隔 10 分钟。一个 Agent 连续自我唤醒 10 次而期间没有任何外部信号，就暂停它的提醒，并告诉它的上级。
- **根 Agent 的自主动作**：在你没说话的情况下，根 Agent 最多创建或指挥下级 30 次（沿用现有限制），之后要先问你。

## 8. 和现有实现的关系

| 现在 | 改成 |
|---|---|
| 会话引擎（会话、续接、回合、活动流） | Agent 的运行时，基本不变 |
| 编排 agent | 根 Agent |
| worker / `ragent worker …` | 子 Agent / `ragent spawn/send/ls/log/stop` |
| issue 加标签、`/ragent` 直接启动工作 | 变成信号，交给认领者或根 Agent |
| 服务器替 Agent 推送、开 PR | Agent 自己用 `git`/`gh` |
| `ragent-status` 里的唤醒 | `ragent remind` |
| `ragent-request`（跨仓库请求）、`ragent:open-issue` | 删除：Agent 用 `spawn` 或 `gh issue create` |
| 启动时的补漏扫描（漏掉的 webhook） | 删除：根 Agent 可以每天自己巡检一次 |
| 工作笔记、项目笔记、记忆提议 | 暂时保留 |
| 接手工作副本（`ragent take/release`） | 保留 |
| 网页上平铺的 worker 列表 | 改为 Agent 树 |

另外，PR #16 里发现的中文乱码问题（Claude 的输出按数据块解码，汉字被块边界切开）会一起修掉。

## 9. 第一版不做

- 其他聊天入口（飞书、Telegram 等）。
- 在聊天里直接登录 Claude。
- 打断一个正在运行的 Agent（新消息要等它这一轮结束）。
- Agent 之间的硬隔离：所有 Agent 用同一个系统用户运行，令牌之类的限制都是软限制。
- 合并的硬确认（点按钮）。

## 10. 验收场景

1. 你说"给 o/r 加 X"：根 Agent 创建子 Agent；子 Agent 开出 PR 并认领它；CI 失败的事件直接到子 Agent，它自己修好；然后把结果交给根 Agent，根 Agent 问你要不要合并；你同意后合并。
2. 子 Agent 觉得任务太大，自己创建两个孙 Agent，并行做完后汇总交上去。孙 Agent 想再往下创建会被拒绝。
3. 根 Agent 设了每天 9 点的巡检。到点醒来，发现 main 上 CI 红了，派一个子 Agent 去修，并告诉你。
4. 没有配置 webhook 的仓库：子 Agent 开完 PR 后给自己设提醒，到点用 `gh` 看 CI。
5. 陌生人在被认领的 PR 上评论：不进任何收件箱。内部人员的评论：直接进认领者的收件箱。
6. 同时有 6 个 Agent 要跑：第 6 个排队，根 Agent 照样能回你。
7. 停掉一个子 Agent：它的子树一起停掉，它认领的 PR 退回给根 Agent。

## 11. 实施顺序

1. **Agent 树和工具**：上级/下级关系、深度和并发上限、`spawn/send/ls/log/stop`；子 Agent 的回复交给上级。
2. **投递和认领**：GitHub 事件以摘要形式按认领投递；`claim/unclaim`；内部人员过滤；去掉 `/ragent` 和标签直接启动工作的逻辑。
3. **提醒**：`remind/every/reminders/cancel`，上线时把旧的唤醒机制迁移过来，以及自我唤醒的上限。
4. **Agent 自己负责交付**：给 Agent 配带令牌的 `gh`；删掉服务器替它推送、开 PR 的代码，以及跨仓库请求、开 issue 两种块。
5. **网页**：显示 Agent 树。
6. **文档**：README，以及接入指南中的 webhook 事件。

每一步都有测试；最后用真 Claude 把第 10 节的验收场景跑一遍。
