// ESLint 平面配置 —— 防御性代码治理的机械手段（政策条文见 docs/约定.md）。
//
// 两类规则是这套治理的核心，都是类型感知规则（需要 tsconfig 项目信息）：
// - no-unnecessary-condition ：揪出"类型已保证却还在写的 if / typeof / ??"——
//   即政策里"边界内不设防"的噪音，机器直接报错，不靠人眼 review；
// - no-floating-promises    ：揪出被丢弃的 Promise——错误静默丢失的主要来源，
//   本工程大量异步边界（stdio / IPC / 引擎进程），这条是 fail-fast 纪律的守门员。
//
// recommendedTypeChecked 打底；随着代码量增长，只增这两类的同类规则，不堆语法风格规则。
import tseslint from 'typescript-eslint'

const mainForbidden = { regex: '^(?:(?:\\.\\./){2,}(?:host|renderer)(?:/|$)|(?:.*\\/)?src\\/(?:host|renderer)(?:/|$)|@\\/)', message: 'main 只消费 protocol/shared/node，禁止依赖独立 Host 或 renderer 实现；main/host 代理属于壳内。' }
const rendererForbidden = [
  { group: ['electron', 'electron/*', '**/host/**', '**/electron/main/**', '@im3/plugin-sdk', '@im3/plugin-sdk/*'], message: 'src/renderer 禁止直接依赖 host、electron/main 或 @im3/plugin-sdk。' }
]
// 允许协议领域进子目录。每段都是模块名，禁止向父目录或其他层解析。
const protocolLocalPath = String.raw`(?:[\x2f][\w-]+)+`
const isolatedFeatures = ['home', 'settings', 'console', 'files', 'embedded']
const allFeatureNames = ['shell', 'workspace', ...isolatedFeatures].join('|')
const rendererFeatureGuards = [
  ...isolatedFeatures.flatMap((feature) => [
    {
      files: [`src/renderer/src/features/${feature}/**/*.{ts,tsx}`],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...rendererForbidden,
            { regex: `^(?:@/features/(?!${feature}(?:/|$))|(?:\\.\\./)+features/)`, message: `feature（${feature}/）禁止横向引用其他 feature；共享能力请下沉到 components/、stores/ 或 lib/。` }
          ]
        }]
      }
    },
    {
      files: [`src/renderer/src/features/${feature}/*.{ts,tsx}`],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...rendererForbidden,
            { regex: `^(?:@/features/(?!${feature}(?:/|$))|(?:\\.\\./)+features/|\\.\\./(?:${allFeatureNames})(?:/|$))`, message: `feature（${feature}/）禁止横向引用其他 feature；共享能力请下沉到 components/、stores/ 或 lib/。` }
          ]
        }]
      }
    },
    {
      files: [`src/renderer/src/features/${feature}/*/*.{ts,tsx}`],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...rendererForbidden,
            { regex: `^(?:@/features/(?!${feature}(?:/|$))|(?:\\.\\./)+features/|\\.\\./\\.\\./(?:${allFeatureNames})(?:/|$))`, message: `feature（${feature}/）禁止横向引用其他 feature；共享能力请下沉到 components/、stores/ 或 lib/。` }
          ]
        }]
      }
    },
    {
      files: [`src/renderer/src/features/${feature}/*/*/*.{ts,tsx}`],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...rendererForbidden,
            { regex: `^(?:@/features/(?!${feature}(?:/|$))|(?:\\.\\./)+features/|\\.\\./\\.\\./\\.\\./(?:${allFeatureNames})(?:/|$))`, message: `feature（${feature}/）禁止横向引用其他 feature；共享能力请下沉到 components/、stores/ 或 lib/。` }
          ]
        }]
      }
    },
    {
      files: [`src/renderer/src/features/${feature}/*/*/*/**/*.{ts,tsx}`],
      rules: {
        'no-restricted-imports': ['error', {
          patterns: [
            ...rendererForbidden,
            { regex: `^(?:@/features/(?!${feature}(?:/|$))|(?:\\.\\./)+features/|\\.\\./\\.\\./\\.\\./(?:\\.\\./)+(?:${allFeatureNames})(?:/|$))`, message: `feature（${feature}/）禁止横向引用其他 feature；共享能力请下沉到 components/、stores/ 或 lib/。` }
          ]
        }]
      }
    }
  ]),
  {
    files: ['src/renderer/src/features/workspace/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          ...rendererForbidden,
          { regex: '^(?:@/features/(?:shell|settings|console|embedded|workspace)(?:/|$)|@/features/home/(?!ConversationStream$)|(?:\\.\\./)+features/(?:shell|settings|console|embedded|workspace)(?:/|$))', message: 'workspace 仅允许组合 files/ 与 home/ConversationStream，禁止引用其他 feature。' }
        ]
      }]
    }
  }
]

export default tseslint.config(
  // tmp/** = 仓库内冒烟脚本临时产物目录（同 out/ 口径 —— 冒烟惯例从仓库外
  // /tmp 挪进项目内时随行，不入 tsconfig 也不挨 lint）
  // reference/** = pi 上游源码参照（上游自己的 .ts 会在类型感知 lint 下炸）
  // scripts/** = 构建期工具脚本（fetch-runtime.mjs 等，同 eslint.config.mjs
  // 口径：纯 JS 不进 tsconfig，projectService 找不到项目即报解析错）
  // tests/integration/*.mjs = 测试夹具脚本（mock-mcp-server.mjs：被测引擎
  // 子进程加载的纯 JS，同上不进 tsconfig）
  // tests/run-tests.mjs = 测试启动器，同为纯 JS，不进 TypeScript 工程。
  {
    ignores: [
      'out/**',
      'out-plugin*/**',
      'coverage/**',
      'dist/**',
      'resources/plugins/**',
      'resources/runtime/**',
      // 独立文档的单文件产物含打包依赖，源码继续参与根目录 lint。
      'docs/架构地图/dist/**',
      // 独立评测工程（M0+），有自己的 tsconfig.json 与 Vitest 套件，避免混入主应用项目检查。
      'evals/**',
      'node_modules/**',
      'eslint.config.mjs',
      'scripts/**/*.mjs',
      'packaging/**',
      'tmp/**',
      // resources/ 是随包资源与 fetch 产物（runtime、插件 dist 等，.gitignore 同口径），无入库源码
      'resources/**',
      'reference/**',
      'tests/run-tests.mjs',
      'tests/integration/**/*.mjs'
    ]
  },
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        // 复用现有两个 ts 工程（tsconfig.node.json / tsconfig.web.json）的类型信息
        projectService: true,
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      '@typescript-eslint/no-unnecessary-condition': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      // Streamdown/react-markdown 的 components 覆盖经 ExtraProps 收到 hast node，
      // 解构丢弃是从 rest spread 里剥掉它的标准手法（不剥会变 DOM 未知属性）——
      // 与基础 eslint 的默认一致，放开 rest 兄弟忽略
      '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }]
    }
  },
  {
    // 固定脚本在 Chromium 隔离世界求值，DOM 类型不加入 Node 工程。
    files: ['src/electron/main/browser/inspection/document.mjs'],
    ...tseslint.configs.disableTypeChecked
  },
  // 目录即边界的静态守卫（docs/架构.md）：用 lint 固化依赖方向，防止跨层回流。
  {
    files: ['src/protocol/**/*.ts'],
    rules: {
      'no-restricted-syntax': ['error', {
        selector: 'TSImportType[source.value!=/^\\.' + protocolLocalPath + '$/]',
        message: '协议内联 import() 类型同样受依赖边界约束，请从 protocol 领域契约导入。'
      }],
      'no-restricted-imports': ['error', {
        patterns: [
          { regex: '^(?!\\.' + protocolLocalPath + '$)', message: 'src/protocol 只允许同级或下级协议模块相对导入。' }
        ]
      }]
    }
  },
  {
    files: ['src/electron/main/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: [
      { group: ['@im3/plugin-sdk', '@im3/plugin-sdk/*'], message: '@im3/plugin-sdk 只允许在 src/electron/main/plugin/ 适配层内消费。' },
      mainForbidden
    ] }] }
  },
  {
    files: ['src/electron/main/plugin/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: [mainForbidden] }] }
  },
  {
    files: ['src/electron/preload/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: [{ group: ['electron/main', '**/electron/main/**', '**/host/**', '**/renderer/**', '@im3/plugin-sdk', '@im3/plugin-sdk/*'], message: 'preload 只消费 protocol/shared 与 Electron 渲染边界 API。' }] }] }
  },
  {
    files: ['src/node/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: [{ group: ['electron', 'electron/*', '**/electron/**', '**/host/**', '**/renderer/**', '@im3/plugin-sdk', '@im3/plugin-sdk/*'], message: 'node 公共实现不依赖 Electron、Host、renderer 或 @im3/plugin-sdk。' }] }] }
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/protocol/**'],
    rules: { 'no-restricted-syntax': ['error', {
      selector: ':matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, TSImportType)[source.value=/(^|\\/)protocol\\//]',
      message: '协议消费者经 protocol 目录公开出口导入，禁止按域深导。'
    }] }
  },
  {
    files: ['src/host/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['electron', 'electron/*', '**/electron/**', '**/renderer/**', '@im3/plugin-sdk', '@im3/plugin-sdk/*'], message: 'src/host 是独立 Node 引擎进程，禁止依赖 Electron、renderer 或 @im3/plugin-sdk。' }
        ]
      }]
    }
  },
  {
    files: ['src/shared/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['electron', 'electron/*', '**/host/**', '**/electron/**', '**/renderer/**', '@im3/plugin-sdk', '@im3/plugin-sdk/*'], message: 'src/shared 是纯壳契约，禁止依赖 host/electron/renderer 或 @im3/plugin-sdk。' }
        ]
      }]
    }
  },
  {
    files: ['src/plugins/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{ group: ['@im3/plugin-sdk', '@im3/plugin-sdk/*'], message: '内置插件不直接依赖 @im3/plugin-sdk。' }]
      }]
    }
  },
  {
    files: ['src/renderer/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: rendererForbidden
      }]
    }
  },
  {
    files: ['src/renderer/src/components/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          ...rendererForbidden,
          { regex: '^(?:@/features/|(?:\\.\\./)+features/)', message: '通用组件（components/）禁止反向依赖业务 feature。' }
        ]
      }]
    }
  },
  {
    files: ['src/renderer/src/components/ui/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          ...rendererForbidden,
          { regex: '^(?:@/features/|(?:\\.\\./)+features/)', message: 'components/ui/ 只放基础原语，禁止依赖业务 feature。' },
          { regex: '^@/stores/(?!appearance$)', message: 'components/ui/ 仅允许订阅 appearance 视觉状态，禁止绑定业务 store。' },
          { regex: '^@/components/(?!ui/|RenderErrorBoundary$)', message: 'components/ui/ 禁止依赖业务组合组件。' }
        ]
      }]
    }
  },
  ...rendererFeatureGuards,
  {
    files: ['src/renderer/src/lib/**/*.{ts,tsx}'],
    ignores: [
      // 既有非 P0-P4 遗留：后续独立重构时迁出 lib/ 或改为注入读取。
      'src/renderer/src/lib/appearance-dom.ts',
      'src/renderer/src/lib/notify.ts',
      'src/renderer/src/lib/workspace-runtime.ts',
      'src/renderer/src/lib/html-render/theme.ts',
      'src/renderer/src/lib/theme/content-theme.ts',
      'src/renderer/src/lib/theme/user-overrides.ts'
    ],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          ...rendererForbidden,
          { regex: '^(?:@/stores(?:/|$)|(?:\\.\\./)+stores(?:/|$))', message: 'lib/ 应保持无 store 依赖；Zustand store 与跨 store 协调动作请放入 stores/。' }
        ]
      }]
    }
  },
  {
    files: ['src/renderer/src/office-frame.tsx', 'src/renderer/src/stores/file-view-state.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          ...rendererForbidden,
          { regex: '^(?:@/stores/(?:file-preview|workspace)(?:$|[/.])|@/lib/(?:ipc|files/client|files/navigator-owner)(?:$|[/.])|\\./stores/(?:file-preview|workspace)(?:$|[/.]))', message: 'opaque Office 沙箱入口禁止拉入主窗 store 或文件 IPC 客户端；视图状态请用 file-view-state。' }
        ]
      }]
    }
  },
  // 随技能原样分发的 Node ESM 是运行时代码；不用TS工程服务，仍保留普通JS语法/未用变量检查。
  {
    files: ['src/plugins/office/kit/**/*.mjs'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { parserOptions: { projectService: false } },
    rules: { '@typescript-eslint/no-require-imports': 'off' }
  }
)
