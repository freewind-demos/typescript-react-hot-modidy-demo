import { useDeferredValue, useEffect, useRef, useState } from 'react';
import * as Babel from '@babel/standalone';
import * as React from 'react';

type VirtualFiles = Record<string, string>;

type ModuleNode = {
  path: string;
  deps: string[];
  importers: string[];
  accepts: string[];
};

type UpdateMode = 'boot' | 'hot-accept' | 'full-reload';

type HmrPlan = {
  boundary: string | null;
  chain: string[];
  invalidated: string[];
  mode: UpdateMode;
};

type LogLevel = 'info' | 'warn' | 'error';

type HmrLog = {
  id: number;
  level: LogLevel;
  title: string;
  detail: string;
};

type RuntimeCacheEntry = {
  exports: unknown;
};

type RuntimeCache = Map<string, RuntimeCacheEntry>;

type RuntimeRefValue = {
  cache: RuntimeCache;
};

type RuntimeSnapshot = {
  Component: React.ComponentType;
  compiled: Record<string, string>;
  error: string | null;
  graph: ModuleNode[];
  logs: HmrLog[];
  plan: HmrPlan;
  revision: number;
  updatedAt: string | null;
};

const ROOT_MODULE_PATH = '/src/root.jsx';
const DEMO_MODULE_PATH = '/src/DemoCard.jsx';
const DATA_MODULE_PATH = '/src/data.js';

const FILE_ORDER = [ROOT_MODULE_PATH, DEMO_MODULE_PATH, DATA_MODULE_PATH];

const INITIAL_FILES: VirtualFiles = {
  [ROOT_MODULE_PATH]: `import React from 'react';
import DemoCard from './DemoCard.jsx';

const PreviewRoot = () => {
  return (
    <div style={{ padding: 16 }}>
      <DemoCard />
    </div>
  );
};

module.hot.accept('./DemoCard.jsx');

export default PreviewRoot;
`,
  [DEMO_MODULE_PATH]: `import React from 'react';
import { copy } from './data.js';

const DemoCard = () => {
  const [count, setCount] = React.useState(0);

  return (
    <section
      style={{
        padding: 16,
        border: '1px solid #d0d7de',
        borderRadius: 8,
        background: '#ffffff',
      }}
    >
      <h3 style={{ margin: '0 0 8px' }}>{copy.title}</h3>
      <p style={{ margin: '0 0 12px', color: '#59636e' }}>{copy.desc}</p>
      <button onClick={() => setCount((value) => value + 1)}>{copy.cta}</button>
      <div style={{ marginTop: 12 }}>count: {count}</div>
    </section>
  );
};

export default DemoCard;
`,
  [DATA_MODULE_PATH]: `
export const copy = {
  title: 'Simple Demo',
  desc: '改左侧虚拟文件，右侧会重新执行受影响模块。',
  cta: 'count + 1',
};
`,
};

const EmptyComponent = () => null;

const compileSource = (path: string, source: string) => {
  const result = Babel.transform(source, {
    filename: path,
    presets: ['react'],
    plugins: ['transform-modules-commonjs'],
    sourceType: 'module',
  });

  if (!result.code) {
    throw new Error(`Babel transform returned empty code for ${path}.`);
  }

  return result.code;
};

const normalizePath = (path: string) => {
  const nextParts: string[] = [];

  for (const part of path.split('/')) {
    if (!part || part === '.') {
      continue;
    }

    if (part === '..') {
      nextParts.pop();
      continue;
    }

    nextParts.push(part);
  }

  return `/${nextParts.join('/')}`;
};

const dirname = (path: string) => {
  const index = path.lastIndexOf('/');
  return index <= 0 ? '/' : path.slice(0, index);
};

const parseImportSpecifiers = (source: string) => {
  const specifiers: string[] = [];
  const matcher =
    /import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|export\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g;

  let match: RegExpExecArray | null = matcher.exec(source);

  while (match) {
    const nextSpecifier = match[1] ?? match[2];

    if (nextSpecifier) {
      specifiers.push(nextSpecifier);
    }

    match = matcher.exec(source);
  }

  return specifiers;
};

const resolveSpecifier = (
  fromPath: string,
  specifier: string,
  files: VirtualFiles,
) => {
  if (!specifier.startsWith('.')) {
    return specifier;
  }

  const base = normalizePath(`${dirname(fromPath)}/${specifier}`);
  const candidates = [base, `${base}.js`, `${base}.jsx`, `${base}/index.js`];

  for (const candidate of candidates) {
    if (candidate in files) {
      return candidate;
    }
  }

  throw new Error(`Cannot resolve "${specifier}" from ${fromPath}.`);
};

const parseAcceptSpecifiers = (
  path: string,
  source: string,
  files: VirtualFiles,
) => {
  const accepts: string[] = [];
  const singleMatcher = /module\.hot\.accept\(\s*['"]([^'"]+)['"]\s*\)/g;
  const arrayMatcher = /module\.hot\.accept\(\s*\[([^\]]+)\]\s*\)/g;

  let single: RegExpExecArray | null = singleMatcher.exec(source);

  while (single) {
    accepts.push(resolveSpecifier(path, single[1], files));
    single = singleMatcher.exec(source);
  }

  let array: RegExpExecArray | null = arrayMatcher.exec(source);

  while (array) {
    const literals = array[1].match(/['"]([^'"]+)['"]/g) ?? [];

    for (const literal of literals) {
      accepts.push(resolveSpecifier(path, literal.slice(1, -1), files));
    }

    array = arrayMatcher.exec(source);
  }

  return accepts;
};

const createGraph = (files: VirtualFiles) => {
  const nodes = new Map<string, ModuleNode>();

  for (const path of Object.keys(files)) {
    const source = files[path];
    const deps = parseImportSpecifiers(source)
      .filter((specifier) => specifier.startsWith('.'))
      .map((specifier) => resolveSpecifier(path, specifier, files));

    nodes.set(path, {
      path,
      deps,
      importers: [],
      accepts: parseAcceptSpecifiers(path, source, files),
    });
  }

  for (const node of nodes.values()) {
    for (const dep of node.deps) {
      const depNode = nodes.get(dep);

      if (depNode) {
        depNode.importers.push(node.path);
      }
    }
  }

  return Array.from(nodes.values());
};

const createBootPlan = (): HmrPlan => ({
  boundary: ROOT_MODULE_PATH,
  chain: [ROOT_MODULE_PATH],
  invalidated: [ROOT_MODULE_PATH, DEMO_MODULE_PATH, DATA_MODULE_PATH],
  mode: 'boot',
});

const createUpdatePlan = (
  graph: ModuleNode[],
  changedPath: string | null,
): HmrPlan => {
  if (!changedPath) {
    return createBootPlan();
  }

  const nodeMap = new Map(graph.map((node) => [node.path, node]));
  const invalidated = new Set<string>([changedPath]);
  const visited = new Set<string>([changedPath]);
  const queue = [{ path: changedPath, chain: [changedPath] }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const node = nodeMap.get(current.path);

    if (!node) {
      continue;
    }

    for (const importer of node.importers) {
      invalidated.add(importer);

      const importerNode = nodeMap.get(importer);

      if (importerNode?.accepts.includes(current.path)) {
        return {
          boundary: importer,
          chain: [...current.chain, importer],
          invalidated: Array.from(invalidated),
          mode: 'hot-accept',
        };
      }

      if (visited.has(importer)) {
        continue;
      }

      visited.add(importer);
      queue.push({
        path: importer,
        chain: [...current.chain, importer],
      });
    }
  }

  return {
    boundary: null,
    chain: Array.from(visited),
    invalidated: Array.from(invalidated),
    mode: 'full-reload',
  };
};

const createLogs = ({
  changedPath,
  plan,
  graph,
  reusedPaths,
}: {
  changedPath: string | null;
  plan: HmrPlan;
  graph: ModuleNode[];
  reusedPaths: string[];
}) => {
  const logs: HmrLog[] = [];
  let index = 1;

  logs.push({
    id: index++,
    level: 'info',
    title: '1. change source',
    detail: changedPath
      ? `textarea 改了 ${changedPath}`
      : '初次启动，先执行整棵虚拟模块树',
  });

  logs.push({
    id: index++,
    level: 'info',
    title: '2. scan graph',
    detail: graph
      .map((node) => `${node.path} -> [${node.deps.join(', ') || 'none'}]`)
      .join('\n'),
  });

  logs.push({
    id: index++,
    level: plan.mode === 'full-reload' ? 'warn' : 'info',
    title: '3. resolve boundary',
    detail:
      plan.mode === 'hot-accept'
        ? `命中 accept 边界 ${plan.boundary}\n链路 ${plan.chain.join(' -> ')}`
        : plan.mode === 'boot'
          ? `启动阶段，默认从 ${ROOT_MODULE_PATH} 开始`
          : `没找到 accept 边界\n链路 ${plan.chain.join(' -> ') || 'none'}\n结果 full reload`,
  });

  logs.push({
    id: index++,
    level: 'info',
    title: '4. invalidate',
    detail: plan.invalidated.join('\n'),
  });

  logs.push({
    id: index++,
    level: 'info',
    title: '5. reuse cache',
    detail: reusedPaths.length > 0 ? reusedPaths.join('\n') : '无，可复用模块为空',
  });

  return logs;
};

const formatTime = () =>
  new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date());

const runVirtualHmr = ({
  changedPath,
  files,
  previous,
}: {
  changedPath: string | null;
  files: VirtualFiles;
  previous: RuntimeRefValue | null;
}) => {
  const graph = createGraph(files);
  const plan = createUpdatePlan(graph, changedPath);
  const invalidatedSet = new Set(plan.invalidated);
  const previousCache = previous?.cache ?? new Map<string, RuntimeCacheEntry>();
  const nextCache: RuntimeCache = new Map();
  const compiled = Object.fromEntries(
    Object.entries(files).map(([path, source]) => [path, compileSource(path, source)]),
  );
  const reusedPaths: string[] = [];

  const executeModule = (path: string): unknown => {
    if (path === 'react') {
      return React;
    }

    if (nextCache.has(path)) {
      return nextCache.get(path)!.exports;
    }

    if (!invalidatedSet.has(path)) {
      const reusable = previousCache.get(path);

      if (reusable) {
        reusedPaths.push(path);
        nextCache.set(path, reusable);
        return reusable.exports;
      }
    }

    const module = {
      exports: {} as Record<string, unknown>,
      hot: {
        accept: (_deps?: string | string[]) => {
          return;
        },
      },
    };

    const localRequire = (specifier: string) => {
      if (!specifier.startsWith('.')) {
        if (specifier === 'react') {
          return React;
        }

        throw new Error(`Unsupported import "${specifier}" in ${path}.`);
      }

      return executeModule(resolveSpecifier(path, specifier, files));
    };

    const evaluator = new Function(
      'exports',
      'module',
      'require',
      compiled[path],
    );

    evaluator(module.exports, module, localRequire);
    nextCache.set(path, { exports: module.exports });
    return module.exports;
  };

  const rootExports = executeModule(ROOT_MODULE_PATH) as {
    default?: React.ComponentType;
  };
  const Component = rootExports.default ?? EmptyComponent;

  return {
    Component,
    compiled,
    graph,
    logs: createLogs({
      changedPath,
      graph,
      plan,
      reusedPaths,
    }),
    plan,
    runtime: {
      cache: nextCache,
    },
    updatedAt: formatTime(),
  };
};

const getModeLabel = (mode: UpdateMode) => {
  if (mode === 'hot-accept') {
    return 'hot accept';
  }

  if (mode === 'full-reload') {
    return 'full reload';
  }

  return 'boot';
};

const App = () => {
  const [files, setFiles] = useState(INITIAL_FILES);
  const [selectedPath, setSelectedPath] = useState(DEMO_MODULE_PATH);
  const [changedPath, setChangedPath] = useState<string | null>(null);
  const deferredFiles = useDeferredValue(files);
  const runtimeRef = useRef<RuntimeRefValue | null>(null);
  const [snapshot, setSnapshot] = useState<RuntimeSnapshot>(() => ({
    Component: EmptyComponent,
    compiled: {},
    error: null,
    graph: [],
    logs: [],
    plan: createBootPlan(),
    revision: 0,
    updatedAt: null,
  }));

  useEffect(() => {
    try {
      const next = runVirtualHmr({
        changedPath,
        files: deferredFiles,
        previous: runtimeRef.current,
      });

      runtimeRef.current = next.runtime;
      setSnapshot({
        Component: next.Component,
        compiled: next.compiled,
        error: null,
        graph: next.graph,
        logs: next.logs,
        plan: next.plan,
        revision: Date.now(),
        updatedAt: next.updatedAt,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSnapshot((prev) => ({
        ...prev,
        compiled: prev.compiled,
        error: message,
        logs: [
          {
            id: 1,
            level: 'error',
            title: 'compile failed',
            detail: message,
          },
        ],
      }));
    }
  }, [changedPath, deferredFiles]);

  const activeSource = files[selectedPath];
  const activeCompiled = snapshot.compiled[selectedPath] ?? '// compile output pending';
  const lineCount = activeSource.split('\n').length;
  const charCount = activeSource.length;
  const PreviewComponent = snapshot.Component;

  return (
    <main className="shell">
      <header className="topbar">
        <div className="topbar-left">
          <strong>virtual-hmr-demo</strong>
          <span>{selectedPath}</span>
        </div>
        <div className="topbar-right">
          <span>{getModeLabel(snapshot.plan.mode)}</span>
          <span>{lineCount}L</span>
          <span>{charCount}C</span>
          <span>{snapshot.updatedAt ?? '--:--:--'}</span>
        </div>
      </header>

      <section className="workspace">
        <article className="panel">
          <div className="panel-head">
            <div>
              <p className="panel-kicker">editor</p>
              <h2>{selectedPath}</h2>
            </div>
            <span className="status-chip status-live">editable</span>
          </div>

          <div className="file-tabs">
            {FILE_ORDER.map((path) => (
              <button
                key={path}
                className={path === selectedPath ? 'tab is-active' : 'tab'}
                onClick={() => setSelectedPath(path)}
                type="button"
              >
                {path.replace('/src/', '')}
              </button>
            ))}
          </div>

          <textarea
            aria-label="virtual file editor"
            className="editor"
            spellCheck={false}
            value={activeSource}
            onChange={(event) => {
              const nextSource = event.target.value;
              setChangedPath(selectedPath);
              setFiles((prev) => ({
                ...prev,
                [selectedPath]: nextSource,
              }));
            }}
          />
        </article>

        <section className="right-column">
          <article className="panel">
            <div className="panel-head">
              <div>
                <p className="panel-kicker">preview</p>
                <h2>root render</h2>
              </div>
              <span
                className={
                  snapshot.error
                    ? 'status-chip status-error'
                    : 'status-chip status-ok'
                }
              >
                {snapshot.error ? 'blocked' : 'applied'}
              </span>
            </div>

            <div className="preview-stage" key={snapshot.revision}>
              <PreviewComponent />
            </div>

            <div className={snapshot.error ? 'console console-error' : 'console'}>
              <div className="console-head">
                <span>runtime console</span>
                <span>{snapshot.error ? 'error' : 'clean'}</span>
              </div>
              <pre>
                {snapshot.error
                  ? snapshot.error
                  : `boundary: ${snapshot.plan.boundary ?? 'none'}\ninvalidated:\n${snapshot.plan.invalidated.join('\n')}`}
              </pre>
            </div>
          </article>

          <article className="panel">
            <div className="panel-head">
              <div>
                <p className="panel-kicker">flow</p>
                <h2>runtime path</h2>
              </div>
            </div>

            <pre className="inline-note">
              edit textarea
              {'\n'}scan import / module.hot.accept
              {'\n'}find invalidated chain
              {'\n'}hit boundary ? hot accept : full reload
              {'\n'}reuse clean cache, re-exec dirty modules
            </pre>
          </article>

          <article className="panel">
            <div className="panel-head">
              <div>
                <p className="panel-kicker">dependency graph</p>
                <h2>module graph</h2>
              </div>
            </div>

            <div className="graph-list">
              {snapshot.graph.map((node) => {
                const isDirty = snapshot.plan.invalidated.includes(node.path);
                const isBoundary = snapshot.plan.boundary === node.path;

                return (
                  <article
                    key={node.path}
                    className={
                      isBoundary
                        ? 'graph-card is-boundary'
                        : isDirty
                          ? 'graph-card is-dirty'
                          : 'graph-card'
                    }
                  >
                    <strong>{node.path}</strong>
                    <p>deps: {node.deps.join(', ') || 'none'}</p>
                    <p>importers: {node.importers.join(', ') || 'none'}</p>
                    <p>accepts: {node.accepts.join(', ') || 'none'}</p>
                  </article>
                );
              })}
            </div>
          </article>

          <article className="panel">
            <div className="panel-head">
              <div>
                <p className="panel-kicker">event log</p>
                <h2>propagation trace</h2>
              </div>
            </div>

            <div className="log-list">
              {snapshot.logs.map((log) => (
                <article
                  key={log.id}
                  className={
                    log.level === 'error'
                      ? 'log-card is-error'
                      : log.level === 'warn'
                        ? 'log-card is-warn'
                        : 'log-card'
                  }
                >
                  <strong>{log.title}</strong>
                  <pre>{log.detail}</pre>
                </article>
              ))}
            </div>
          </article>

          <article className="panel">
            <div className="panel-head">
              <div>
                <p className="panel-kicker">compiled output</p>
                <h2>compiled {selectedPath}</h2>
              </div>
            </div>

            <pre className="compiled-code">{activeCompiled}</pre>
          </article>
        </section>
      </section>
    </main>
  );
};

export default App;
