import { defineConfig } from 'vitepress'

export default defineConfig({
  title: 'Google ADK 源码解析',
  description: 'Google Agent Development Kit——多模态 Agent 构建框架深度剖析',
  lang: 'zh-CN',
  base: '/',

  head: [
    ['link', { rel: 'icon', href: '/logo.png' }],
  ],

  themeConfig: {
    logo: { src: '/logo.png', alt: 'Google ADK' },

    nav: [
      { text: '首页', link: '/' },
      { text: '开始阅读', link: '/chapters/01-overview' },
    ],

    sidebar: [
      {
        text: '第一部分：基础架构',
        items: [
          { text: '第1章 ADK 总览', link: '/chapters/01-overview' },
          { text: '第2章 仓库结构', link: '/chapters/02-repo-structure' },
          { text: '第3章 Agent 基类', link: '/chapters/03-agent-base' },
          { text: '第4章 LLM Agent', link: '/chapters/04-llm-agent' },
          { text: '第5章 工作流 Agent', link: '/chapters/05-workflow-agents' },
          { text: '第6章 工具系统', link: '/chapters/06-tool-system' },
        ],
      },
      {
        text: '第二部分：核心机制',
        items: [
          { text: '第7章 多 Agent 协作', link: '/chapters/07-multi-agent' },
          { text: '第8章 会话与记忆', link: '/chapters/08-session-memory' },
          { text: '第9章 事件系统', link: '/chapters/09-event-system' },
          { text: '第10章 Runner 运行时', link: '/chapters/10-runner' },
          { text: '第11章 Artifact 服务', link: '/chapters/11-artifact-service' },
          { text: '第12章 代码执行', link: '/chapters/12-code-execution' },
        ],
      },
      {
        text: '第三部分：进阶主题',
        items: [
          { text: '第13章 模型集成', link: '/chapters/13-model-integration' },
          { text: '第14章 Grounding 机制', link: '/chapters/14-grounding' },
          { text: '第15章 评估框架', link: '/chapters/15-evaluation' },
          { text: '第16章 部署方案', link: '/chapters/16-deployment' },
          { text: '第17章 A2A 协议', link: '/chapters/17-a2a-protocol' },
          { text: '第18章 设计哲学', link: '/chapters/18-design-philosophy' },
        ],
      },
      {
        text: '附录',
        items: [
          { text: '附录A 阅读路径', link: '/chapters/appendix-a-reading-path' },
          { text: '附录B API 参考', link: '/chapters/appendix-b-api-reference' },
          { text: '附录C 术语表', link: '/chapters/appendix-c-glossary' },
        ],
      },
    ],

    socialLinks: [
      { icon: 'github', link: 'https://github.com/google/adk-python' },
    ],

    outline: {
      level: [2, 3],
      label: '本页目录',
    },

    docFooter: {
      prev: '上一章',
      next: '下一章',
    },

    search: {
      provider: 'local',
      options: {
        translations: {
          button: { buttonText: '搜索', buttonAriaLabel: '搜索' },
          modal: {
            noResultsText: '没有找到结果',
            resetButtonTitle: '清除查询',
            footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' },
          },
        },
      },
    },
  },
})
