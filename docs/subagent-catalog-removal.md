# 子代理删除后的残留：根因与修复机制

## 症状

删掉一个子代理会话后，磁盘上的东西确实没了（会话日志目录、投影缓存、工作区记账），`discover` 也不再列出它，但**父会话的界面里那一行还在**：

- 会话面板的「子代理」活动列表；
- 会话头部的面包屑/子代理树；
- 删除动作返回成功，刷新页面也还在。

普通（非子代理）会话没有这个问题。

## 根因（两层，缺一不可）

### 1. 父会话日志里留着"这个孩子存在"的持久事实

DSH 的子代理目录不是查询磁盘算出来的，而是**父会话自己日志里 `subagent/catalog` 事件的只增折叠**（`@deepseek-ai/dsh-subagent` 的 `subagentCatalog` 投影，见 `src/catalog.ts` 的 `subagentCatalogProjectionDefinition`）。

- 事件只有"新增"，没有删除、没有墓碑；
- 投影的 `wire.view` 直接把折叠结果原样交给客户端；
- 客户端不校验"这个子会话还在不在"，直接把每一条都渲染成一行。

所以插件的删除只是把**子会话的**文件删掉了，**父会话**的日志一个字没动，目录投影就永远列着它。

### 2. `api-session/removed` 对子代理是"降级"语义

插件删完会广播 `api-session/removed`。但客户端 `SessionManager.handleSessionRemoved` 对 durable subagent 只把它改成"未运行"：

```ts
const durableSubagent = this.subagentAddress(sessionId) !== undefined
  || this.summaries.some(s => s.sessionId === sessionId && s.origin === 'subagent')
this.recordMutation(durableSubagent
  ? { kind: 'status', sessionId, running: false, agentAvailable: false }
  : { kind: 'remove', sessionId })
```

原因很正当：正常的 agent 释放也会发同一个事件，此时子会话的历史还要能打开。于是插件只广播这个事件，界面那一行一定留着。

## 修复机制

不放任父会话日志被改写（它是只增的事实源，还要对旧版本可读），改成**墓碑 + 读侧过滤 + 主动刷新**：

| 层 | 改动 |
| --- | --- |
| 宿主（本插件） | 每次干净删除后（含级联的每个子会话）把归一化 id 写入 `$DSH_HOME/storages/session-delete/deleted-sessions.json`：合并、去重、临时文件 + 改名原子写。写失败不静默，结果里记一条 `INCOMPLETE: catalog-tombstone`，返回体多一个 `tombstoned` 字段。 |
| 运行时（`dsh-subagent`） | 目录投影的 `wire.view` 过滤掉墓碑里的 childId。`wire.view` 是所有读取路径的唯一汇合点——实时 `getProjections`、缓存读、`publishView` 推送帧、列表 summary hints、`ctx.subagents.listChildren`——所以界面、`discoverTree`、级联删除本身一致地看不到已删子会话。墓碑文件缺失/损坏时不过滤、不抛错，按 `mtime+size` 缓存。 |
| 客户端（本插件） | 删除成功后按 `descendants` 找到受影响的父会话，`sessions.refreshProjections(parent)` 重新拉取（宿主视图已过滤），再 `sessions.refresh()` 重拉列表，让 durable subagent 的残留行立刻消失，无需刷新页面。 |
| 首次启动迁移 | 插件激活后在后台跑一次：读 `subagent/catalog` 事实，子会话已不在磁盘的写墓碑；不删文件、不改日志；完成写 `storages/session-delete/backfill.json`，之后不再跑。`backfillOnStart: false` 可关闭 |

运行时没有删除事件，所以**这一版必须打运行时补丁**。补丁只改 `wire.view` 的返回值，不写日志、不改进程状态、不改数据格式：

```sh
# 先停掉 DSH，再打补丁（默认目录按你的安装位置替换）
node scripts/patch-dsh-subagent-catalog.mjs --app-root "D:/dsh/resources/app/dsh"

# 重启 DSH：首次启动会在后台自动回填历史删除
```

补丁行为：

- 幂等；首次写入前保留 `lib/index.js.ghostfix.bak`；
- 锚点（import 行 + `subagentCatalogEntries`）必须**恰好命中一次**，否则拒绝写入，不会写坏文件；
- `--check` 只报告状态；`--revert` 从备份还原；
- DSH 升级/重装会覆盖该文件：重新执行即可。

## 验证

- 删除一个已结束的子会话：主会话的目录行、活动行、面包屑立即消失；刷新页面、重启 DSH 都不再回来。
- 删除父会话：级联的子会话全部消失，且父会话被分叉出的分支不受影响（分支保护逻辑未改动）。
- 删除一个不存在的/已删的 id：不产生墓碑副作用，返回 `not found`。
- 仍有日志的子会话：目录照常显示，`subagentTiming`、token 统计、点击打开都不受影响。
- 损坏墓碑文件：目录照常显示（不误删），下次删除会重建文件。
- 真实语料重放：父会话日志里 7 条 catalog 事实，6 条子会话已不在磁盘、1 条仍在 —— 视图隐藏 6 条、保留 1 条。

## 已知边界

- 只隐藏墓碑里有的 id。手工在资源管理器里删日志不走本插件，不会写墓碑；删掉 `storages/session-delete/backfill.json` 后重启，首次启动迁移会补上。
- 父会话被分叉时，分叉继承的 catalog 事件里同一 childId 也被同一墓碑隐藏（符合预期：那段历史指向的会话已经不存在）。
- 这是本机补丁，不是 DSH 上游能力。上游若给目录加上正式的删除/失效事件，应改用它并撤掉补丁。

## 第二次根因：删除成功但那一行仍在（客户端重读被 `ready` 短路吃掉）

现象：顶部按钮或行内菜单删除子会话，提示成功，父会话的子代理面板里那一行不消失（刷新页面/重启后才没了）。

宿主侧没有问题：删除路由返回成功时日志目录、投影缓存、工作区记账都已清掉，墓碑已写；宿主每次读 `subagentCatalog` 视图都按墓碑过滤。

问题在客户端的一次「重读」：

1. 宿主不会主动推这一行消失——`dsh-session-projection` 的 `publishView()` 只在投影 **state 变化** 时重算并推帧，删子会话不产生父会话的新事件。
2. 于是删除成功后客户端调用 `sessions.refreshProjections(parent)` 想重新拉一次；
3. 但 DSH `SessionManager.refreshProjections(sessionId)` 第一行是
   `if (this.projectionLoads.get(sessionId)?.state === 'ready') return Promise.resolve()`。
   父会话面板正开着时它的投影必然是 `ready`，这次调用**立刻完成、不发任何请求**，客户端手里的旧 catalog 原样保留。

修法：调用前撤掉就绪让路标记，让重读真的发生（拿不到内部字段时不抛错、退化为旧行为）：

```js
const manager = sessions.manager
...
if (manager && manager.projectionLoads && typeof manager.projectionLoads.delete === 'function') manager.projectionLoads.delete(parent)
await sessions.refreshProjections(parent)
```

修好后：宿主返回的视图已按墓碑过滤，面板随之更新，行即时消失，不需要刷新页面。

验证（离线驱动已安装的 `client.js`，假 store 复刻 DSH 的 `ready` 短路）：

- 未修版：`fetches=0`，旧行仍在（2/3 FAILED）。
- 已修版：3/3 PASS。
- 真机：顶部按钮、右键菜单两条入口各删一个子会话，行即时消失，墓碑新增对应 id，会话目录消失。

边界：这处修复依赖客户端 `SessionManager` 的内部字段名 `projectionLoads`（TS private，编译后是普通属性）。DSH 升级若改名，守卫会让它静默退回旧症状；升级后重跑上面的验证。
