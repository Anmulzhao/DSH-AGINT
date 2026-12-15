<div align="center">
  <img src="docs/assets/brand/png/agint-logo-512.png" width="300" alt="AGINT">
</div>

# AGINT

English | [中文](README.md)

> A **self-evolving agent framework** built on DeepSeek Harness (`dsh`).

**v0.34.1** · 37 mounted plugins (37 mount declarations) · 1 preset · 25 preset tool rows · 13 skills · 30 cron jobs.
These are repository-level facts. Version: first row of `VERSION`. Plugins: `node bin/verify-manifests.mjs`. Preset and skill counts: `presets/agint/`. Live runtime numbers are not in this file (see `AGENTS.local.md`, not tracked).

- **Philosophy**: beauty = simple + true + dependable + proactive + safe. When two of these conflict, the earlier one wins.
- **Position**: `dsh` is the upstream runtime. AGINT is a specification plus a plugin set on top of it. It is not a fork. It is not an AGI implementation. It is the engineering skeleton for memory, reflection, constraints, metrics and evaluation. Every new feature must pass D-QAF evaluation.
- **Constitution**: the D-QAF four-stage pipeline, the HARM four-dimension metrics, and the evolution memory layer. See [`docs/evolution-framework.md`](./docs/evolution-framework.md). Automation is the default. Human approval is only a fallback. Every new mechanism ships with a kill-switch, enabled out of the box, with a degraded fallback and an audit exit.

## Four layers

| Layer | Content | Location |
|---|---|---|
| **bundle** | `@agint/host`: all plugins plus mount patches | `package.json` + `cordis.patch.yml` |
| **preset** | The Zhinjin (智进) persona, its tool set and its skills; 1 preset: `agint` | `presets/agint/` |
| **plugin** | 37 mounted plugins in 9 groups (preset / memory / governance / reflection & evolution / quality / closed loop / execution / observation / host lifecycle) | `plugins/agint-*/` |
| **data** | Memory / rules / metrics / dreams / reviews | Runtime data. It does not enter the repository. |

> Three sub-presets (`agint-blockchain` / `agint-investor` / `agint-ops`) moved to the private `agint-presets` repository on 2026-10-26. They ship as `@agint/presets`. Install this repository first.

## Install

Prerequisites: Node.js ≥ 22 (24 LTS recommended) · python3 · `dsh` 0.2.2 – 0.3.x (matrix in [`VERSION`](./VERSION)) · the target profile is initialized.

```sh
git clone https://github.com/Anmulzhao/DSH-AGINT.git ~/projects/AGINT
cd ~/projects/AGINT
./install/install.sh --profile=web      # web is the default; use --profile=desktop for the desktop profile
```

You can also install from npm. The package does not bundle `dsh`: install and initialize `dsh` first.

```sh
npm i -g @agint/host
agint init --profile=desktop            # runs install/install.sh, then asserts registration
agint verify                            # checks only, writes nothing
```

The npm route needs bash (built in on Linux/macOS; install Git for Windows) and python3. `agint init` prints manual steps and exits 2 when bash is missing.

After the install, **restart the target profile**. The bundle layer and the profile layer do not hot-reload. To remove AGINT, run `./install/uninstall.sh`.

> One preset serves every profile: `$DSH_HOME/.agent-presets/agint/` holds a single file set shared by web and desktop. Its 25 tool declarations anchor to `.agint-bundle/plugins/` and do not vary with `--profile`. The installer verifies all 25 targets and reports any that are missing.

Four hard rules:

1. Always name the exact version when you upgrade `dsh`. `npm i -g @deepseek-ai/dsh@latest` silently downgrades.
2. The `node_modules` entry inside the package is a junction to the official `dsh` package. `rm -rf` follows the link and deletes that package. Keep it when you uninstall.
3. If the install ends with no error but nothing looks installed, the bundle is most likely not registered in `dsh.profile.bundles` (install step 3.5).
4. `!!js` in `cordis.patch.yml` must be a scalar. A block collection or a template makes the whole bundle patch fail to parse. `dsh` then silently skips `@agint/host`, and the UI shows no error. Run `node bin/check-patch-yaml.mjs` after you edit the file.

For more troubleshooting, see [`docs/dsh-integration.md`](./docs/dsh-integration.md). For container deployment, use [`docker/`](./docker/).

## Repository self-checks

After you change a plugin, run four steps in order:

1. `node bin/check-patch-yaml.mjs` — the patch YAML parses.
2. `node bin/check-wiring.mjs` — the wiring is live.
3. `node bin/check-dsh-compat.mjs` — `dsh` compatibility.
4. `node bin/check-boundary.mjs` — the capability boundary is clean.

The other self-checks (manifest / tool schema / memory layer / local-state write-back) carry their own usage notes in the scripts under `bin/`.

## Release

Do it in order:

1. Bump `version` in `package.json`.
2. Write what changed in the `## 当前` section of `VERSION`.
3. Commit and push `main`.
4. Create a GitHub Release. Use tag `v<version>`, for example `v0.34.1`.

When the Release is published, `.github/workflows/publish.yml` runs three steps: check the tag against `package.json` → run `bin/check-publish-safety.mjs` → `npm publish --access public --tag latest`.

Prerequisite: add `NPM_TOKEN` in repository Settings → Secrets. Use a granular token scoped to `@agint` with publish permission only. To avoid a long-lived secret, switch to OIDC trusted publishing. The comments at the end of the workflow show the three edits.

This package does **not** use staged publishing. Before a release, confirm the npm organization has staged publishing turned off. When it is on, `npm publish` only moves the version into the staging area. The CLI still reports success, but the public cannot see it, and a maintainer must click Approve on the web. Step 9 of the workflow polls the registry and fails after 5 minutes if the version never appears.

## Documentation map

| What you want | Where to go |
|---|---|
| Runtime state (real numbers, authoritative) | Repo-level: first row of `VERSION` · `presets/agint/`; machine-level: `AGENTS.local.md` (not tracked) |
| Architecture / plugin detail | [`docs/architecture.md`](./docs/architecture.md) · [`docs/plugins/`](./docs/plugins/) |
| `dsh` integration / install troubleshooting | [`docs/dsh-integration.md`](./docs/dsh-integration.md) |
| Security boundary / kill-switch list | [`docs/security-boundary.md`](./docs/security-boundary.md) |
| Capability ownership / boundary rules | [`docs/capability-boundary.md`](./docs/capability-boundary.md) |
| **Known gaps (read this before you draw a conclusion)** | [`docs/known-limitations/`](./docs/known-limitations/) |
| Ops SOP / pitfall records / evaluation scenarios | [`docs/operations/`](./docs/operations/) · [`docs/lessons/`](./docs/lessons/) · [`eval/scenarios/`](./eval/scenarios/) |
| Roadmap / changelog / PHILOSOPHY | [GitHub Wiki](https://github.com/Anmulzhao/DSH-AGINT/wiki) |

Docs under `docs/` are written in Chinese. This README is the only English entry point.

Three environment variables: `DSH_HOME` (the data root, default `$HOME/.dsh`) · `AGINT_PROFILE` (the `install.sh` target profile, `web` if unset) · `AGINT_HOME`, which has **two meanings** — `install.sh` reads it as the source root, while plugins read it as the data root. Set it wrong and the system writes data into the repository directory. The design note is in `docker/entrypoint.sh`.

## License

MIT
