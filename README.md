
# 数据库 · 单招研习社（机房局域网版）

Use MIT to Open Score

**版本：v3.0（SQLite 重构版）**  
**适用环境：Windows 10/11，需要 Node.js 26 LTS 运行时**  
**部署模式：教师机单机局域网服务，学生机浏览器访问**

---

## 一、这是什么

面向单招数据库课程的局域网学习与练习平台。教师机启动服务后，学生机通过局域网地址访问，支持：

- 章节知识点学习、章节练习、填空题判分、综合题情境材料
- 模拟试卷、随机组卷、错题统计、班级学情看板
- 教师端：班级名单管理、题库答案修订、学生密码重置、学习记录重置、实时在线状态
- 反作弊统计：有效作答去重、快速点击识别、每日 300 题上限、可疑学生标记

**架构特点**：
- 服务端只用 Node.js 内置模块，**零第三方依赖**，不需要 `npm install`
- 数据库使用 Node 26 内置的 `node:sqlite`，数据落在 `data\state.db`
- 学生端和教师端都在 `index.html` 单文件内，服务端通过 `/api/*` 与前端通信

---

## 二、目录结构

```
数据库学习平台-改进版/
├── server.js                 服务端主程序
├── index.html                前端单文件应用
├── questions.json            题库
├── mock_papers.json          模拟卷
├── seed_roster.json          初始班级名单（首次建库时使用）
├── 启动教师端.bat            双击启动服务
├── 使用说明.txt / .doc       本说明
├── assets/                   题目图片资源
├── data/
│   ├── state.db              当前 SQLite 数据库（核心数据）
│   ├── state.db-wal          预写日志（运行时存在，勿删）
│   ├── state.db-shm          共享内存索引（运行时存在，勿删）
│   ├── state.json.migrated   旧版 JSON 数据备份（迁移后自动改名）
│   └── state.backup-*.db     关键操作前自动热备
└── node/
    ├── node-v26.15.0-win-x64/  Node 26 运行时
    └── sqlite-tools-win-x64-3540100/  SQLite 命令行工具
```

---

## 三、首次启动与数据迁移

### 1. 启动

双击目录下的 `启动教师端.bat`。控制台出现：

```
============================================================
  数据库 · 单招研习社 · 机房局域网版（SQLite）已启动
  教师机本机打开： http://localhost:8080
  学生机请打开下面任一地址：
    http://192.168.x.x:8080    (以太网)
  数据库文件：...\data\state.db
============================================================
```

浏览器会自动打开本机页面。**请勿关闭控制台窗口**，关掉即停止服务，学生无法登录。

### 2. 自动迁移

如果目录中还有旧版 `data\state.json`，且 `data\state.db` 不存在，启动时会自动：

1. 读取 `state.json`，把班级、名单、学生记录、答案修订导入 `state.db`；
2. 把 `state.json` 改名为 `state.json.migrated` 留底；
3. 控制台打印 `[迁移] state.json 已导入 state.db`。

**注意**：迁移只在 `state.db` 不存在时触发一次。如果启动后没有看到迁移日志，且数据为空，请确认 `state.db` 是否之前已生成过空库——删除 `data\state.db*`（含 `-wal` `-shm`），把 `state.json.migrated` 改回 `state.json`，再启动一次。

### 3. 端口占用

默认端口 `8080`。若被占用，服务会从 `8080` 依次尝试到 `8100`。控制台会打印实际端口，按控制台显示的地址访问。

---

## 四、教师端登录与日常操作

### 1. 登录

在浏览器首页右上角切换到“教师端”，默认账号密码：

- 账号：`teacher`
- 密码：`123456`

**建议首次登录后在 `server.js` 中修改 `TEACHER_PASS`**（或后续改为环境变量），避免局域网学生直接进入教师端。

### 2. 班级与名单

- **新建班级**：输入班级名称（至少 2 个字），导入姓名、学号名单。学号支持 1—24 位字母/数字/下划线。
- **导入名单**：支持 CSV 模板。同班学号重复会报错；同名不同学号会提示但允许。
- **覆盖 / 追加**：`replace` 覆盖当前名单但保留已设置密码；`merge` 追加或按学号更新。
- **删除班级**：会先热备 `data\state.backup-before-delete-class-*.db`，再级联删除该班学生数据与会话。

### 3. 学生登录与密码

- 学生**首次登录**用“姓名 + 学号”激活，系统要求设置 4 位数字密码。
- 之后用“姓名 + 4 位密码”登录。
- 同一账号同一时间只允许一个会话；后登会顶掉前一个（前端提示 `SESSION_REPLACED`）。
- 教师可重置某学生密码，重置后该生所有会话失效，需重新激活。
- 教师可修改学生姓名；同班重名会被拒绝。

### 4. 题库与答案修订

- 教师端“题库管理”可查看题目、修改答案/解析/题干/图片。
- 修改后的题目会覆盖原题下发，原题仍在 `questions.json`；重置即恢复原题。
- 答案修订保存在 `answer_edits` 表，不会修改 `questions.json` 源文件。

### 5. 学习记录重置

按学生、按范围重置：

- `all`：清空全部记录
- `practice`：清随机练习
- `exam`：清模拟卷
- `chapter`：清指定章节相关记录

重置前自动热备 `state.backup-before-reset-student-*.db`。

---

## 五、数据库与备份

### 1. 数据库文件

- 主库：`data\state.db`
- 运行时伴随 `state.db-wal`、`state.db-shm`，**服务运行中不要单独删改**。
- 停止服务后可用 `sqlite3.exe` 查看：

```bat
node\sqlite-tools-win-x64-3540100\sqlite3.exe data\state.db ".tables"
node\sqlite-tools-win-x64-3540100\sqlite3.exe data\state.db "SELECT count(*) FROM students;"
```

### 2. 备份

- **手动备份（推荐停服后）**：直接复制 `data\state.db`（以及 `-wal`、`-shm`）到安全位置。
- **在线热备（服务运行中）**：

```bat
node\sqlite-tools-win-x64-3540100\sqlite3.exe data\state.db ".backup data\state.backup-manual.db"
```

- 系统在**删班级、重置学生记录**前会自动生成 `state.backup-*.db` 热备文件。

### 3. 恢复

1. 关闭服务；
2. 把当前 `data\state.db`（及 `-wal`、`-shm`）移走；
3. 把备份的 `.db` 文件改名为 `state.db` 放回 `data\`；
4. 重新启动服务。

### 4. 数据查询示例

```sql
-- 查看班级
SELECT id, json_extract(data,'$.name') AS name FROM classes;
-- 查看某学生数据
SELECT sid, length(data), updated_at FROM students WHERE sid='23';
-- 查看教师改过的题
SELECT qid, json_extract(data,'$.updatedAt') FROM answer_edits;
```

---

## 六、常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 双击 bat 全是“不是内部或外部命令” | bat 被误覆盖成 JS/其他内容，或编码乱码 | 确认 bat 是 `@echo off` 开头的批处理文件；另存为 ANSI 编码 |
| `Cannot access 'DATA_DIR' before initialization` | `DB_FILE` 声明在 `DATA_DIR` 之前 | 把 `DB_FILE` 放到 `DATA_DIR` 定义之后（已修复） |
| `SyntaxError: Unexpected end of input` | `server.js` 被截断、少括号 | 重新完整保存 `server.js`，`node --check server.js` 确认输出为空 |
| 启动无迁移日志且名单空 | `state.db` 已存在空库，未触发迁移 | 删除 `data\state.db*`，把 `state.json.migrated` 改回 `state.json` 再启动 |
| 学生提示“已在另一台设备登录” | 同一账号多标签/多机登录 | 关闭旧页面重新登录；或教师重置密码 |
| 学生答了题但教师端没变化 | 前端页面未刷新或写点未落库 | 检查 `/api/student/sync` 请求是否 200；查 `students.updated_at` 是否更新 |
| 8080 端口被占 | 其他程序占用 | 查看控制台实际端口；或关掉占用程序 |
| 控制台中文乱码 | bat/控制台编码不一致 | bat 另存为 ANSI，或在 bat 首行后加 `chcp 65001 >nul` |

---

## 七、升级与安全建议

1. **改教师默认密码**：`server.js` 中 `TEACHER_PASS = '123456'` 建议改为强密码或从环境变量读取。
2. **不要暴露到公网**：这是局域网教学服务，无 HTTPS、无登录限流，仅限机房内网使用。
3. **定期备份**：每天课后执行一次 `.backup` 或复制 `state.db`。
4. **题库答案暴露风险**：当前 `/api/questions` 未鉴权，能访问服务的人可拉取含 `answer` 的题库。如需防作弊，后续应加登录校验并隐藏 `answer`。
5. **Node 版本**：使用包内 Node 26.15.0；Node 18 已 EOL，不要再回退。

---

## 八、接口速查（维护用）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查 |
| GET | `/api/classes` | 班级摘要 |
| GET | `/api/questions` | 全量题库（含答案，当前无鉴权） |
| GET | `/api/mock-papers` | 模拟卷 |
| POST | `/api/teacher/login` | 教师登录 |
| GET | `/api/teacher/state` | 教师端状态（需 `x-teacher-token`） |
| POST | `/api/teacher/class` | 切换班级 |
| POST | `/api/teacher/roster` | 导入/新建名单 |
| POST | `/api/teacher/class/delete` | 删除班级 |
| POST | `/api/teacher/question` | 修订题目 |
| POST | `/api/teacher/question/reset` | 重置题目修订 |
| POST | `/api/teacher/student/password/reset` | 重置学生密码 |
| POST | `/api/teacher/student/name` | 修改学生姓名 |
| POST | `/api/teacher/student/reset` | 重置学生记录 |
| POST | `/api/student/login` | 学生登录/激活 |
| POST | `/api/student/set-password` | 设置 4 位密码 |
| POST | `/api/student/sync` | 同步学习数据 |
| POST | `/api/student/progress` | 实时学习状态 |
| POST | `/api/student/leaderboard` | 排行榜 |

---

**最后一句给维护者**：如果后面还要改 `index.html` 里底部的“数据保存在 state.json”文案、或者把 `/api/questions` 加上鉴权，记得同步更新本说明书对应章节。

