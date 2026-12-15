// @ts-check
// Note: type annotations allow type checking and IDEs autocompletion

const lightCodeTheme = require('prism-react-renderer/themes/github');
const darkCodeTheme = require('prism-react-renderer/themes/dracula');

/** @type {import('@docusaurus/types').Config} */
const config = {
  title: 'JenSoft Detox',
  tagline: 'Gray box end-to-end testing and automation framework for React Native apps',
  url: 'https://jensoftnet.github.io',
  baseUrl: '/Detox/',
  onBrokenLinks: 'throw',
  onBrokenMarkdownLinks: 'warn',
  favicon: '/img/favicon.png',
  organizationName: 'JenSoftNet',
  projectName: 'Detox',
  themes: [
    [require.resolve('@easyops-cn/docusaurus-search-local'), { hashed: true, docsDir: '../docs', docsRouteBasePath: 'docs', indexBlog: true }]
  ],
  plugins: ['docusaurus-plugin-sass',
    ['@docusaurus/plugin-client-redirects',
      {
        redirects: [
          {
            from: '/docs',
            to: '/docs/introduction/getting-started',
          },
          {
            from: '/docs/config/session',
            to: '/docs/config/client',
          },
          {
            from: '/docs/cli/run-server',
            to: '/docs/cli/server',
          }
        ]
      }
    ]
  ],
  presets: [
    [
      '@docusaurus/preset-classic',
      /** @type {import('@docusaurus/preset-classic').Options} */
      ({
        blog: {
          path: 'blog',
          // Simple use-case: string editUrl
          // editUrl: 'https://github.com/facebook/docusaurus/edit/main/website/',
          // Advanced use-case: functional editUrl
          editUrl: ({ locale, blogDirPath, blogPath, permalink }) =>
            `https://github.com/JenSoftNet/Detox/edit/master/website/${blogDirPath}/${blogPath}`,
          editLocalizedFiles: false,
          authorsMapPath: 'authors.yml',
          blogTitle: 'Blog',
          blogDescription:
            'Detox announcements.',
          blogSidebarCount: 5,
          blogSidebarTitle: 'All our posts',
          routeBasePath: 'blog',
          include: ['**/*.{md,mdx}'],
          exclude: ['**/_*.*', '**/_*/**'],
          postsPerPage: 10,
          truncateMarker: /<!--\s*(truncate)\s*-->/,
          showReadingTime: true
        },
        docs: {
          path: '../docs',
          sidebarPath: require.resolve('./sidebars.js'),
          editUrl: 'https://github.com/JenSoftNet/Detox/edit/master/docs/',
          // Until the first release cuts a snapshot, the current docs are v21 rather than "Next"
          versions: require('./versions.json').length ? {} : { current: { label: 'v21' } },
          remarkPlugins: [[require('@docusaurus/remark-plugin-npm2yarn'), { sync: true }]]
        },
        pages: {
          remarkPlugins: [[require('@docusaurus/remark-plugin-npm2yarn'), { sync: true }]]
        },
        theme: {
          customCss: require.resolve('./src/css/custom.scss')
        }
      })
    ]
  ],

  themeConfig:
  /** @type {import('@docusaurus/preset-classic').ThemeConfig} */
    ({
      navbar: {
        title: 'JenSoft Detox',
        logo: {
          alt: 'JenSoft',
          src: '/img/logo.png'
        },
        items: [
          {
            type: 'doc',
            docId: 'introduction/getting-started',
            position: 'left',
            label: 'Docs'
          },
          {
            type: 'doc',
            docId: 'config/overview',
            position: 'left',
            label: 'API'
          },
          {
            type: 'doc',
            docId: 'contributing',
            position: 'left',
            label: 'Contribute'
          },
          {
            to: 'blog',
            label: 'Blog',
            position: 'left'
          },
          {
            type: 'docsVersionDropdown',
            position: 'right',
            dropdownActiveClassDisabled: true
          },
          {
            href: 'https://github.com/JenSoftNet/Detox',
            position: 'right',
            className: 'header-github-link',
            'aria-label': 'GitHub repository'
          }
        ]
      },
      footer: {
        style: 'light',
        links: [
          {
            title: 'Docs',
            items: [
              {
                label: 'Getting Started',
                to: 'docs/introduction/getting-started'
              },
              {
                label: 'Contributing to Detox',
                to: 'docs/contributing'
              }
            ]
          },
          {
            title: 'Issues',
            items: [
              {
                label: 'Create new issue on Github',
                href: 'https://github.com/JenSoftNet/Detox/issues/new/choose'
              }
            ]
          },
          {
            title: 'More',
            items: [
              {
                label: 'GitHub',
                href: 'https://github.com/JenSoftNet/Detox'
              }
            ]
          }
        ]
      },
      docs: {
        sidebar: {
          autoCollapseCategories: true
        }
      },
      prism: {
        additionalLanguages: ['ini', 'java'],
        theme: lightCodeTheme,
        darkTheme: darkCodeTheme
      },
      colorMode: {
        defaultMode: 'dark',
        disableSwitch: false,
        respectPrefersColorScheme: false
      }
    })
};

module.exports = config;
