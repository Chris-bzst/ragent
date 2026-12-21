# Ragent 设计：自主闭环（PR 从打开到合并）

## 1. 问题

真实模拟里，事情做到"PR 开出来、问题问清楚"就停了，剩下的全落在人身上：

- CI 挂了，要人去看日志、再叫 worker 修；
- 有人 review 提了意见，要人用 `/ragent` 转告；
- 别的 PR 先合并导致冲突，要人发现并叫 worker 解决；
- PR 合并或关闭了，worker 和编排 agent 都不知道；
- 最后的合并，也要人自己去 GitHub 点。

一个真实的同事会自己盯着自己开的 PR：CI 红了就修，有意见就改，冲突了就解决。好了就告诉你"可以合并了"，你说一句"合吧"，他就去合。

## 2. 目标

worker 开出的 PR，直到合并或关闭，都由 Ragent 自己推进。人只需要做决定：回答问题、说"可以合并"。

## 3. 信号从哪里来：Ragent 自己盯着 PR

**轮询，而不是依赖 webhook。** 原因：

- 现有仓库的 webhook 只订阅了 `issues` 和 `issue_comment`。要收到 CI、review、合并等事件，每个仓库都得重新配置；令牌通常也没有改 webhook 的权限。
- webhook 投递失败了 GitHub 不会重试，轮询不怕漏。
- 一个同事"盯着自己的 PR"，本来就是主动去看。

**盯哪些 PR：** 会话在 `ragent/` 分支上，有 PR 号，没有关闭。也就是 Ragent 自己开的 PR，不碰别人的 PR。

**频率：** 默认每 60 秒（`RAGENT_PR_POLL_SEC`）看一遍所有被盯的 PR。每个 PR 每次大约调 3–4 个 API：PR 本身、检查结果、review。10 个 PR 每小时大约 2000 次调用，在令牌每小时 5000 次的额度内。

如果仓库配置了 `pull_request`、`check_suite`、`pull_request_review` 等事件的 webhook，收到时会立刻看一次这个 PR，只是让反应更快，不是必需的。

## 4. 每次看一个 PR，会发现什么、怎么处理

| 发现 | 处理 |
|---|---|
| **已合并** | 会话标为完成并关闭；告诉编排 agent "PR #N 已合并" |
| **被关闭、没合并** | 会话关闭；告诉编排 agent |
| **CI 失败**（当前提交的检查全部跑完，有失败的） | 给 worker 发消息：哪些检查失败、失败摘要，GitHub Actions 的话附上失败任务日志的最后约 150 行；worker 修复、提交，服务器推送后 CI 重跑 |
| **CI 全部通过** | 告诉编排 agent "PR #N 检查通过"，由它决定要不要告诉你 |
| **有冲突**（`mergeable: false`） | 给 worker 发消息：和 `<base>` 冲突了，把 base 合进来、解决冲突、提交 |
| **新的 review**（内部人员：OWNER/MEMBER/COLLABORATOR） | 要求修改或留了评论：把 review 正文和逐行评论（文件:行号：内容）作为一条消息发给 worker。批准：告诉编排 agent "PR #N 已被 X 批准" |

每种情况只处理一次：

- CI 结果按提交记，同一个提交只发一次；
- 冲突按"PR 头 + base 头"记；
- review 记住最后处理过的 id。

这些都记在会话的 `prWatch` 里，重启后也不会重复。

**PR 上的普通评论**：在 Ragent 自己开的 PR 上，内部人员的评论不用再加 `/ragent` 前缀，直接算作给 worker 的消息，就像同事会看自己 PR 上的所有评论一样。这条走现有的 `issue_comment` webhook。

## 5. 防止无限循环

CI 修不好时，可能一直"失败 → 修 → 再失败"。所以同一个 PR 在没有人说话的情况下，最多自动修 3 次 CI（`RAGENT_CI_FIX_MAX`）。之后不再自动发消息，改为告诉编排 agent："CI 修了 3 次还是失败"。有人（你、或 PR 上的内部人员）说话后，计数清零。

冲突也受同样的次数限制（每个"PR 头 + base 头"只发一次，最多自动解决 3 次）。review 来自人，不受限制。

计数只能由人清零：你说的话（包括通过编排 agent 转给 worker 的），或者 PR 上内部人员的评论。编排 agent 自己主动发给 worker 的消息不会清零。

## 6. 合并

新增 `ragent worker merge <id>`，只有编排 agent 能用。服务器合并前会检查：

- PR 还开着，没有冲突；
- 当前提交的检查没有失败、没有还在跑的（没有检查也行）。

合并方式是 squash，带 sha 校验：PR 在这期间被推了新提交就不合。合并后照常收到"已合并"的信号。

**合并要你在聊天里点按钮确认。** `ragent worker merge <id>` 不会直接合并：服务器先检查这个 PR 现在能不能合（CI、冲突、worker 是否空闲等），能合就在聊天里显示一张卡片「合并 PR #N？[合并] [暂不]」。只有你点了合并，服务器才会再检查一遍然后合并。如果在问你之后 PR 又有了新提交，这次确认就失效，需要重新询问。为什么这样做：编排 agent 是一个持续的会话，任何转述进来的文字（比如 worker 引用的评论）都会留在它的上下文里，所以"它说你同意了"这件事靠不住，只有你的点击可靠。注入的文字最多能让卡片出现，你不点就不会合并。也正因为这样，编排 agent 可以在 PR 绿了以后主动给你出卡片。

## 7. 编排 agent 看到什么

worker 的消息和以前一样以 `[worker <id> · <位置> · <状态>] …` 的形式到达，新增几类：

- `PR #N 已合并` / `已关闭`；
- `检查通过` / `已被 X 批准`；
- `CI 修了 3 次还是失败`。

worker 修 CI、解冲突、改 review 的结果，也照常回到编排 agent。由它决定告诉你什么，例如"#1 CI 绿了，也被批准了，可以合并吗？"

## 8. 第一版不做

- 盯别人开的 PR。
- 自动合并（不经过你）。
- 部署后的验证。

## 9. 验收场景

1. worker 开的 PR CI 失败：worker 收到失败日志，修好后推送，CI 变绿，编排 agent 告诉你可以合并。
2. CI 一直失败：自动修 3 次后停下，告诉你。
3. 另一个 PR 先合并导致冲突：worker 收到消息，解决冲突后推送。
4. 有人在 PR 上提了"要求修改"的 review：worker 按意见修改，在 Ragent 里回复。
5. 你说"合并 #1"：编排 agent 合并它；PR 合并后会话关闭，编排 agent 告诉你。
6. PR 有失败的检查时，合并请求被拒绝，并说明原因。

## 10. 实现情况（第一版）

六个验收场景都有端到端测试（`backend/test/conversations.e2e.test.js` 的 "the PRs workers open are followed until merged"）。

- `pollPr()` 看一个 PR，`pollPrs()` 按 `RAGENT_PR_POLL_SEC` 定时看所有被盯的 PR。收到 PR 相关的 webhook 后 3 秒内会再看一次那个 PR。
- CI 结果用 check runs 加 commit statuses 判断。GitHub Actions 的失败任务，通过 `actions/jobs/<id>/logs`（会跳转到日志文件）取日志的最后 150 行。
- 发给 worker 的 CI 失败和冲突消息走 `ragent` 频道，worker 的回复留在 Ragent 里，不评论到 PR 上。review 以 review 作者的身份进入会话，回复贴在 PR 上。
- 有人说话时，`ciFixes` 计数清零。
- `ragent worker merge <id>`：先检查 PR 状态、冲突和检查结果，再 squash 合并，并带 sha 校验。
- 令牌需要额外的只读权限：Actions、Checks、Commit statuses。

## 11. 审查后的补充

- **上线前就存在的 PR**：第一次检查时只记录当时的状态（已合并、CI 结果、冲突、旧 review），不通知编排 agent，也不让 worker 动手。判断依据是 PR 不是 Ragent 新开的（没有 `prAt`）。
- **API 额度**：
  - CI 结果确定后，每 10 轮才再看一次（收到 webhook 时立刻看）；
  - review 只在 PR 有变化时读；
  - 一天没变化的 PR 每 10 轮看一次；
  - 剩余额度低于 300 时暂停轮询。
- **合并的前提**（出卡片时检查一次，你点按钮时再检查一次）：
  - 看门程序确认过的"全部通过"，或者合并时自己等一个稳定期再确认；
  - 没有 CI 的仓库，提交出现至少 `RAGENT_NO_CI_WAIT_SEC`（默认 120 秒）后才能合并；
  - worker 空闲、没有人接手、没有未读消息；
  - 指定的 PR 号仍是这个 worker 当前的 PR。
- **只认 Ragent 自己的 PR**：`ragent/` 分支，并且是 Ragent 自己发起的会话（worker、网页、issue）。
- **哪些算失败**：被取消的重复运行不算失败；`action_required` 视为还在等待。
- **重新打开**：没合并就被关闭的 PR，两周内会低频检查是否被重新打开。
- **PR 上不带 `/ragent` 的评论**：机器人账号（`[bot]`、`type: Bot`）的评论直接忽略。同一个 PR 上连续送给 worker 的这类评论最多 `RAGENT_PR_COMMENT_MAX` 条（默认 10），之后要有人写 `/ragent`，或者你通过编排 agent 说话，才会恢复。review 不会清零这些计数，因为 review 机器人也常用成员账号运行。
