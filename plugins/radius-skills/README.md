# Radius skills

The `radius-skills` plugin gives an AI coding agent three skills for [Radius](https://radapp.io) application modeling. Run them in this order:

| Skill               | What it does                                                                                                                            |
|---------------------|-----------------------------------------------------------------------------------------------------------------------------------------|
| `radius-app-model`  | Models an application's source code as a platform-neutral Radius application graph in `.radius/app.bicep`.                              |
| `radius-app-plan`   | Plans the model for a cloud provider: it checks the provider's Recipe pack and the values that the provider limits.                     |
| `radius-app-deploy` | Makes the planned model ready to deploy: it wires settings, credentials as `@secure()` parameters and Radius secrets, and image builds. |

Each skill runs Node.js scripts from its own `scripts/` folder. The scripts write a run in `.radius/`, check it, and publish it only when the check passes.

## Requirements

- Node.js 18 or later, as `node` on `PATH`.
- The Radius CLI (`rad`) 0.60 or later. The scripts use `$RADIUS_RAD_BINARY` when it is set, then the copy that the Radius Copilot extension manages, then `rad` on `PATH`.
- The Bicep CLI. The scripts use `$BICEP` when it is set, then the managed copy, then `~/.rad/bin/bicep`, then `bicep` on `PATH`, and run `rad bicep download` when none exists. A Radius release after 0.62.0 loads its Bicep extension from GHCR, which needs Bicep 0.46.1 or later.

## Install

Install either `radius-skills` or the `radius` plugin, not both. The `radius` plugin, which adds the Radius Canvas to the GitHub Copilot app, already includes these three skills. With both installed, Copilot lists two copies of each skill.

### GitHub Copilot CLI

```sh
copilot plugin marketplace add radius-project/ai-extensions
copilot plugin install radius-skills@radius-plugins
```

Skip the first command if you already added the marketplace for the `radius` plugin. In a session, `/plugin install radius-skills@radius-plugins` loads the skills right away. To use a skill, type `/radius-app-model`, or describe the task. If another installed plugin has a skill with the same name, type the plugin's name first: `/radius-skills:radius-app-model`.

To update, run `copilot plugin marketplace update radius-plugins`, then `copilot plugin update radius-skills@radius-plugins`. To remove the plugin, run `copilot plugin uninstall radius-skills@radius-plugins`.

In the GitHub Copilot app, open **Customize**, add the `radius-project/ai-extensions` marketplace if it is missing, search for `radius-skills`, and select **Install**.

### Claude Code

```sh
claude plugin marketplace add radius-project/ai-extensions
claude plugin install radius-skills@radius-plugins
```

In a session, run `/plugin marketplace add radius-project/ai-extensions` and `/plugin install radius-skills@radius-plugins`, then `/reload-plugins`. To use a skill, type `/radius-skills:radius-app-model`, or describe the task.

To update, run `claude plugin marketplace update radius-plugins`, then `claude plugin update radius-skills@radius-plugins`, and restart Claude Code. In a session, open `/plugin`, then **Installed**, then **Update now**. To remove the plugin, run `claude plugin uninstall radius-skills@radius-plugins`.

### Codex

```sh
codex plugin marketplace add radius-project/ai-extensions
codex plugin add radius-skills@radius-plugins
```

In the TUI, use `/plugins`. To use a skill, type `$radius-skills:radius-app-model`, or describe the task.

To update, run `codex plugin marketplace upgrade radius-plugins`. To remove the plugin, run `codex plugin remove radius-skills@radius-plugins`. The Codex IDE extension does not load plugins, so install the skills one at a time with the commands in the next section.

### One skill at a time

Install from a release tag. Replace `<version>` with a released version, such as `0.1.0`.

With GitHub CLI 2.90.0 or later, install each skill, here for Claude Code:

```sh
gh skill install radius-project/ai-extensions plugins/radius-skills/skills/radius-app-model \
  --pin 'radius-skills@<version>' --agent claude-code --scope user
```

Repeat for `radius-app-plan` and `radius-app-deploy`. `--agent` also accepts `github-copilot` and `codex`. To update, run the same command with the new `--pin` and `--force`; `gh skill update` skips pinned skills.

With the `skills` CLI, install all three skills for three agents:

```sh
npx -y skills add 'https://github.com/radius-project/ai-extensions/tree/radius-skills@<version>/plugins/radius-skills' \
  --skill '*' -a claude-code -a codex -a github-copilot -y
```

To update, run `add` again with the new tag. To remove the skills, run `npx skills remove radius-app-model radius-app-plan radius-app-deploy`.

Install from a `radius-skills@<version>` tag, not from `main`. The skills on `main` do not include their shared scripts, which the release build copies into each skill.

## License

Apache-2.0. The plugin ships its license in the `LICENSE` file.
