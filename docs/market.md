# 全崽插件市场 v1（索引格式 / 签名规范 / 自托管）

本文写给两类人：
- **自托管市场的人**：你要知道索引长什么样、签名怎么签、服务怎么起；
- **想收录插件的人**：你要知道审核会卡哪些点。

> 适用范围：全崽 0.1.x，索引 schema `qz-market/1`。
> 市场是**纯静态**的：一个 JSON 索引 + 若干个插件文件，任何静态服务器都能托管。

## 1. 结构总览

```
https://your-host/market.json      # 索引（必须叫什么都不重要，只要 URL 填对）
https://your-host/files/...        # 插件文件，路径与索引里的 files[].path 对应
```

索引里声明 `baseUrl`，全崽下载时拼成 `{baseUrl}/{path}`。

## 2. 索引格式

```json
{
  "schema": "qz-market/1",
  "updatedAt": "2027-01-01T00:00:00.000Z",
  "baseUrl": "https://your-host/files",
  "entries": [
    {
      "id": "hello-qz",
      "name": "Hello 全崽",
      "version": "0.1.0",
      "description": "一句话说明",
      "publisherKey": "<ed25519 公钥 SPKI DER 的 base64>",
      "files": [
        { "path": "plugin.json", "sha256": "<64 位小写十六进制>" },
        { "path": "index.cjs", "sha256": "<64 位小写十六进制>" }
      ],
      "signature": "<对「去掉 signature 的条目」的 ed25519 签名 base64>"
    }
  ]
}
```

字段校验规则（不满足就整条索引判坏，界面会逐条列出原因）：

| 字段 | 规则 |
|---|---|
| `schema` | 必须等于 `qz-market/1` |
| `baseUrl` | 必须 `http://`、`https://` 或 `file://` 开头 |
| `entries[].id` | `^[a-z0-9][a-z0-9._-]*$` |
| `entries[].name` | 非空 |
| `entries[].version` | `x.y.z`（允许 `v` 前缀） |
| `entries[].publisherKey` | 合法的 ed25519 SPKI（base64），不是就拒 |
| `entries[].files` | 非空；`path` 不得是绝对路径或包含 `..`；`sha256` 必须是 64 位十六进制；**必须包含 `plugin.json`** |
| `entries[].signature` | 非空 |

## 3. 签名规范（必须严格照做，否则验不过）

1. 取条目对象，**删掉 `signature` 字段**；
2. 用规范化 JSON 序列化：对象键名字典序排列、`undefined` 字段剔除、**数组保持原序**；
3. 用发布者 ed25519 私钥对这段 UTF-8 字节签名，`crypto.sign(null, bytes, privateKey)`；
4. 结果 base64 放进 `signature`。

任何白空格、字段顺序、数字格式的差异都会导致验签失败——所以**不要手写签名载荷**，用下面的脚本生成。

```js
// sign-market.mjs —— node sign-market.mjs <私钥文件> <条目 JSON 文件>
import crypto from 'node:crypto';
import fs from 'node:fs';

const [, , keyFile, entryFile] = process.argv;
const privateKey = crypto.createPrivateKey(fs.readFileSync(keyFile));
const entry = JSON.parse(fs.readFileSync(entryFile, 'utf8'));

const canonical = (value) => {
  const walk = (input) => {
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === 'object') {
      const out = {};
      for (const key of Object.keys(input).sort()) {
        if (input[key] === undefined) continue;
        out[key] = walk(input[key]);
      }
      return out;
    }
    return input;
  };
  return JSON.stringify(walk(value));
};

const { signature, ...rest } = entry;
entry.files = entry.files.map((file) => ({
  ...file,
  sha256: crypto.createHash('sha256').update(fs.readFileSync(file.path)).digest('hex'),
}));
entry.signature = crypto.sign(null, Buffer.from(canonical({ ...entry, signature: undefined }), 'utf8'), privateKey).toString('base64');
fs.writeFileSync(entryFile, JSON.stringify(entry, null, 2));
console.log('已签名：', entry.id);
```

生成密钥对（只做一次，私钥离线保存）：

```bash
node -e "const c=require('crypto');const{publicKey,privateKey}=c.generateKeyPairSync('ed25519');require('fs').writeFileSync('market-key.pem',privateKey.export({type:'pkcs8',format:'pem'}));console.log('公钥(SPKI base64)：',publicKey.export({format:'der',type:'spki'}).toString('base64'))"
```

## 4. 安装流程（按这个顺序执行，不可交换）

1. **验签**：条目签名不过 → 直接拒绝，提示「条目可能被改动」；
2. **信任**：发布者指纹必须在 `market-trusted.json` 里，否则拒绝并显示指纹，由用户点「信任此发布者」；
3. **下载 + 哈希**：逐个 `GET {baseUrl}/{path}`，边下边算 sha256，任何一个不匹配就整体失败；
4. **清单校验 + 落盘**：交给插件加载器做 `plugin.json` 校验与原子复制（先装到 `<id>.installing-<pid>` 再改名）。

下载过程中的临时目录是 `plugins/.market-tmp-<id>`，**无论成败都会删掉**——半截插件比没有插件更危险。

## 5. 自托管

```bash
# 目录结构
market/
├── market.json
└── files/
    ├── plugin.json
    └── index.cjs

# 起服务（任选其一）
npx serve market -l 8080
python -m http.server 8080 --directory market
```

然后把 `http://127.0.0.1:8080/market.json` 填进「设置 → 市场 → 索引地址」，点「拉取」。

首次安装前必须先信任发布者（界面上会有「信任此发布者」按钮）。信任列表存在
`%APPDATA%\QuanZai\market-trusted.json`，可以手工删除来实现撤销。

## 6. 收录流程（社区部分）

当前**没有公开的托管市场**，也没有在线收录入口。想让大家装到你的插件，有两条路：

1. 直接把插件目录发给对方，用「从本地安装」（不需要签名）；
2. 自建索引并托管，把索引地址发给对方（需要签名 + 信任）。

如果你要维护一个公共索引，建议的审核清单：

- [ ] `plugin.json` 能被全崽加载（`status: ok`），不是 `invalid` / `incompatible`
- [ ] `files` 与仓库实际文件一致，sha256 全部匹配
- [ ] 签名用发布者私钥签的，且公钥指纹在索引 README 里公开可核对
- [ ] `permissions` 与实际行为一致（声明 `fs: none` 就不要读文件）
- [ ] 插件代码里没有外网请求与子进程调用，或已在 `permissions` 里声明

## 7. 诚实边界

- **没有强制的 HTTPS**：索引可以用 `http://`，这条链路本身不加密，中间人可以替换索引（但替换不了签名，除非发布者私钥泄漏）。
- **没有撤销列表**：发布者私钥泄漏后，只能手工从 `market-trusted.json` 删掉指纹。
- **没有版本范围与增量更新**：一条索引一个版本，装新版本等同重新安装（会覆盖）。
- **没有社区服务**：没有账户、评分、下载量统计，也没有在线提交入口；上面的收录流程是「建议流程」，不是已实现的产品功能。
- **索引由客户端每次重新拉取**，没有本地缓存与离线模式（拉不到就如实报错）。
