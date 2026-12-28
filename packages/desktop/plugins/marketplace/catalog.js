// Bundled catalog embedded as a CommonJS module so it ships with the plugin's `.psbc`
// bytecode (the build embeds `.js` files, not arbitrary `.json` assets).
module.exports = {
  "categories": [
    {
      "id": "ai-intelligence",
      "name": "AI & Intelligence"
    },
    {
      "id": "productivity",
      "name": "Productivity"
    },
    {
      "id": "development-tools",
      "name": "Development Tools"
    },
    {
      "id": "ui-design",
      "name": "UI & Design"
    },
    {
      "id": "git-version-control",
      "name": "Git & Version Control"
    },
    {
      "id": "cloud-devops",
      "name": "Cloud & DevOps"
    },
    {
      "id": "utilities",
      "name": "Utilities"
    }
  ],
  "entries": [
    {
      "type": "plugin",
      "bundled": false,
      "id": "github",
      "name": "GitHub",
      "version": "1.0.0",
      "contract": "1.0",
      "description": "Connect repositories, pull requests, issues, and workflows with Censor.",
      "category": "git-version-control",
      "icon": "https://cdn.simpleicons.org/github/ffffff",
      "oauth": {
        "provider": "github",
        "scopes": [
          "repo",
          "gist",
          "read:org",
          "workflow"
        ]
      },
      "linkScopes": [
        {
          "title": "Gists",
          "detail": "Read and write access"
        },
        {
          "title": "Organizations and teams",
          "detail": "Read-only access"
        },
        {
          "title": "Repositories",
          "detail": "Public and private"
        },
        {
          "title": "Workflow",
          "detail": "Update GitHub Action workflow files."
        }
      ],
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "browser",
      "name": "Browser",
      "version": "1.1.0",
      "contract": "1.13",
      "description": "Web pages in a session's side region: a tab per page with its address bar, options menu, device toolbar, settings and new tab page, Open browser and the pane's keys, the + menu's Browser row, the element picker's notes, the history, and the agent's browser tools",
      "category": "productivity",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "btw",
      "name": "BTW",
      "version": "0.2.0",
      "contract": "1.0",
      "description": "Side questions: /btw asks the session's model a one-shot question in a tab of its own, without adding to the conversation",
      "category": "ai-intelligence",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "context",
      "name": "Context",
      "version": "0.3.0",
      "contract": "1.15",
      "description": "A session's context window breakdown: proportional map, growth over time, and granular source ledger",
      "category": "ai-intelligence",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "debug",
      "name": "Debug",
      "version": "0.2.0",
      "contract": "1.0",
      "description": "The debug bar: the latest turn's time and tokens per second, the motion tools, memory diagnostics and the plugin console in local and Beta builds, and heap snapshots",
      "category": "development-tools",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "file",
      "name": "Files",
      "version": "1.0.0",
      "contract": "1.14",
      "description": "A session's workspace files: the Files tabs with the folder tree and the open file, Open file, and the narrow Files view",
      "category": "development-tools",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "goal",
      "name": "Goal",
      "version": "0.3.0",
      "contract": "1.6",
      "description": "The session's /goal above its composer: whether it's active, paused or reached, with its objective, its last reason, Pause, Resume and Clear",
      "category": "ai-intelligence",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "microsoft-office",
      "name": "Microsoft Office",
      "version": "1.0.0",
      "contract": "1.0",
      "description": "Read-only previews of Word, Excel and PowerPoint files in the file view",
      "category": "productivity",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "pairing",
      "name": "Pairing",
      "version": "0.2.0",
      "contract": "1.0",
      "description": "Settings > Pairing: pair another device with a QR code, remote access through the background service, and keep the screen active",
      "category": "cloud-devops",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "marketplace",
      "name": "Plugins",
      "version": "0.1.0",
      "contract": "1.22",
      "description": "Browse and manage Censor plugins",
      "category": "productivity",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "review",
      "name": "Review",
      "version": "1.0.0",
      "contract": "1.1",
      "description": "A session's changes: the Review tab with its change tree and the diff of one file, the narrow Changes view, and the changes other plugins read",
      "category": "git-version-control",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "rune-ui",
      "name": "Rune UI",
      "version": "0.1.0",
      "contract": "1.0",
      "description": "Generative UI: a reply's ```ui outlines draw as native frames, rows, chats, facts and statuses rather than code",
      "category": "ui-design",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "details",
      "name": "Session details",
      "version": "0.2.0",
      "contract": "1.0",
      "description": "The session header's details popover: the server's MCP servers with their switches, its plugins and its skills, and the session's automations",
      "category": "development-tools",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "media",
      "name": "Session media",
      "version": "0.1.0",
      "contract": "1.15",
      "description": "Open session files and jump to turns from group headings",
      "category": "productivity",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "sources",
      "name": "Sources",
      "version": "0.2.0",
      "contract": "1.0",
      "description": "A turn's web searches and the pages it opened, in a tab of their own (an experiment)",
      "category": "ai-intelligence",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "ssh",
      "name": "SSH",
      "version": "0.2.0",
      "contract": "1.1",
      "description": "OpenCode servers on hosts you reach over SSH: Add SSH server, the tunnel, sign-in prompts and each host's row in Settings > Servers",
      "category": "cloud-devops",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "terminal",
      "name": "Terminal",
      "version": "1.0.0",
      "contract": "1.0",
      "description": "A session's terminals: their tabs, Toggle terminal and New terminal, the + menu's Terminal row, and the narrow Terminal view",
      "category": "development-tools",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "updater",
      "name": "Updater",
      "version": "1.0.0",
      "contract": "1.11",
      "description": "Keeps OpenCode current: the titlebar's Update pill, Settings > Updates, Check for Updates…, and What's new after an update",
      "category": "utilities",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "usage",
      "name": "Usage",
      "version": "1.0.0",
      "contract": "1.5",
      "description": "View your OpenCode Go allowance and Console budgets",
      "category": "utilities",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    },
    {
      "type": "plugin",
      "bundled": true,
      "id": "wsl",
      "name": "WSL",
      "version": "0.2.0",
      "contract": "1.1",
      "description": "OpenCode servers in your WSL distros: Add WSL server, each distro's server started and watched, and its row in Settings > Servers",
      "category": "cloud-devops",
      "publisher": {
        "id": "censor",
        "name": "Censor",
        "verified": true
      }
    }
  ]
};
