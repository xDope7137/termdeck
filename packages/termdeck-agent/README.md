# termdeck-agent

Connect a machine to [Termdeck](https://termdeck.io), the web UI for Claude Code, Codex, Grok and Antigravity CLI sessions. Your coding agents keep running on your own machine; you drive them from any browser or phone.

This CLI installs the Termdeck agent, keeps it running across reboots, and repairs or removes it. It works on macOS, Linux and Windows.

## Install the agent

Get a machine token from **Settings, Machines & accounts, Add machine** in the [Termdeck dashboard](https://termdeck.io), then run this on the machine you are connecting:

```sh
npx -y termdeck-agent@latest install --token agt_your_token
```

The machine shows as online in the dashboard within a few seconds. On Windows, run it as `npx.cmd` in PowerShell and approve the UAC prompt: the agent registers a logon task so it starts again after a reboot.

## Commands

| Command | What it does |
| --- | --- |
| `install --token agt_...` | Installs the agent and registers it with systemd, launchd, cron or Task Scheduler |
| `status` | Shows whether the agent is installed and running, its version and its log path |
| `logs [--lines N]` | Prints the end of the agent log |
| `repair` | Removes and reinstalls the agent, reusing the token already on the machine |
| `uninstall` | Stops the agent and deletes it and its token |

Options: `--yes` skips the "read the source first?" prompt, `--master URL` points at a different Termdeck server.

## What runs on your machine

This package contains the whole agent (`agent/`) and its install, repair and uninstall scripts (`install/`). It is built and published by a GitHub workflow in [the public repo](https://github.com/xDope7137/termdeck) with npm provenance, so the npm page links each version to the commit that built it. Installing from it downloads no code from termdeck.io; only the agent's two npm dependencies (`ws`, `chokidar`) are fetched.

Before installing, the CLI checks every agent file against the release signature in `agent/update-signature.json`, under the key pinned in `agent/update-signature.js`, and refuses if one does not match. The agent runs the same check on every update it takes later. It dials out to termdeck.io over one WebSocket, so there is no port to open, and it can only do what its `capabilities.js` lists.

Requirements: Node.js 18 or newer. The agent updates itself after install.

## Links

- [Install guide](https://termdeck.io/docs/install)
- [How Termdeck works](https://termdeck.io/docs/how-it-works)
- [Security and privacy](https://termdeck.io/docs/security)
- [Troubleshooting](https://termdeck.io/docs/troubleshooting)
