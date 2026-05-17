# typescript-react-hot-modidy-demo

这不是“真 webpack / vite HMR”。

这是个把 HMR 核心流程拆开给你看的 demo：

- 不读磁盘文件
- 不跑 bundler dev server
- 不做 socket 推送
- 只在浏览器内，用 `textarea` 充当“虚拟文件”

目标只有 1 个：

- 让你看懂“文件变了以后，为什么页面能只更新一部分”

## 跑法

```bash
pnpm install
pnpm dev
```

## 页面在干啥

左边：

- 3 个虚拟文件
- `root.jsx`
- `DemoCard.jsx`
- `data.js`

右边：

- `preview`
- `module graph`
- `event log`
- `compiled output`

你改左边任意文件，其实就是改内存里的 `files[path]` 字符串。

然后 demo 重新跑一遍简化版 HMR 流程。

## 原理

### 1. 虚拟文件系统

代码里没有去 watch 硬盘。

真正的数据源是：

- `INITIAL_FILES`
- `files` state

也就是：

- 路径 → 源码字符串

这相当于一个极小的内存文件系统。

## 2. 先编译，不先执行

每个虚拟文件先过一遍 Babel：

- JSX → 普通 JS
- ESM → CommonJS

对应 fn：

- `compileSource`

所以右下角 `compiled output` 里，你能直接看到转译结果。

## 3. 扫 import，建模块图

demo 不靠真实 bundler parser。

这里只做了最小实现：

- 用正则扫 `import`
- 用正则扫 `module.hot.accept`

对应 fn：

- `parseImportSpecifiers`
- `parseAcceptSpecifiers`
- `createGraph`

产物是每个模块 3 类关系：

- `deps`
- `importers`
- `accepts`

这就是右侧 `module graph`。

## 4. 文件改了，先找影响范围

当你改一个虚拟文件：

1. 记录 `changedPath`
2. 从这个模块开始向上找 `importer`
3. 把沿路模块标成 `invalidated`
4. 如果某个上层模块 `accept` 了当前模块
5. 就把它当成 HMR boundary
6. 在这里停

对应 fn：

- `createUpdatePlan`

它会产出：

- `invalidated`
- `chain`
- `boundary`
- `mode`

`mode` 只有 3 种：

- `boot`
- `hot-accept`
- `full-reload`

## 5. 不是全量重跑

真正关键在这。

demo 里有一个运行时 cache：

- `runtimeRef.current.cache`

执行模块时：

- dirty 模块 → 重跑
- clean 模块 → 复用旧 exports

对应 fn：

- `runVirtualHmr`
- 里面的 `executeModule`

所以这个 demo 想表达的核心不是“改了以后重新 render”。

而是：

- 先算 dirty
- 再尽量复用 clean
- 只重执行必要模块

这才是 HMR 的味道。

## 6. 为什么右侧会立刻变

因为根模块最后会导出一个 React 组件：

- `root.jsx -> export default PreviewRoot`

runtime 重跑后，会拿到新的 `root exports.default`，再把它放回 React 渲染树。

对应逻辑：

- `runVirtualHmr` 返回新的 `Component`
- `useEffect` 里更新 `snapshot`
- React 重新 render

所以你看到的是：

- “模块重新执行” 先发生
- “页面更新” 后发生

不是反过来。

## 7. `module.hot.accept` 在这 demo 里代表啥

例子里：

```js
module.hot.accept('./DemoCard.jsx');
```

意思不是“这里真的接上了 bundler HMR runtime”。

这里只把它当成一个声明：

- `root.jsx` 愿意接住 `DemoCard.jsx` 的更新

于是当 `DemoCard.jsx` 变了：

- 向上找 importer
- 找到 `root.jsx`
- 发现它 accept 了这个依赖
- 更新就在这里收口

如果没有 accept：

- demo 会落到 `full-reload`

## 8. 这 demo 故意简化了什么

它没实现这些：

- 真实文件监听
- websocket 推送更新消息
- AST 级 import 分析
- CSS HMR
- React Fast Refresh state 保留策略
- 循环依赖处理
- dispose / self-accept / error recovery 全流程

所以它不是 bundler。

它只是把 HMR 里最值得先看懂的骨架留下来：

- 文件内容变
- 模块关系算出来
- 失效范围往上冒泡
- 命中 boundary
- dirty 重跑
- clean 复用
- 最后 UI 更新

## 看这个 demo 的正确姿势

建议你这样改左侧代码：

1. 先改 `data.js`
2. 看 `event log` 里 dirty 链最短
3. 再改 `DemoCard.jsx`
4. 看 boundary 还是 `root.jsx`
5. 最后删掉 `module.hot.accept('./DemoCard.jsx')`
6. 再改一次 `DemoCard.jsx`
7. 看 `mode` 变成 `full-reload`

这样最容易看懂：

- accept boundary 到底起什么作用

## 对照代码看

核心都在 [src/App.tsx](./src/App.tsx)：

- `INITIAL_FILES`：虚拟文件系统
- `compileSource`：编译
- `createGraph`：模块图
- `createUpdatePlan`：失效传播与 boundary
- `runVirtualHmr`：cache + 重执行

界面样式在 [src/index.css](./src/index.css)。
