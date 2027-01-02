<div align="center"><img src="docs/assets/brand/png/agint-logo-512.png" width="300" alt="AGINT"></div>

# AGINT

English | [中文](README.md)

> A **self-evolving agent framework** built on DeepSeek Harness (`dsh`).

**v0.35.2** · 37 mounted plugins · 1 preset · 25 tool rows · 13 skills · 34 cron jobs (repo-level facts: `VERSION` first row, `node bin/verify-manifests.mjs`, `presets/agint/`; machine state in `AGENTS.local.md`).

**Philosophy**: beauty = simple + true + dependable + proactive + safe; earlier wins on conflict. **Position**: a spec and plugin set on top of the `dsh` runtime (not a fork, not AGI), providing the engineering skeleton for memory, reflection, constraints, metrics and evaluation; new features must pass D-QAF. **Constitution**: D-QAF four-stage pipeline + HARM four-dimension metrics + evolution memory layer ([`docs/evolution-framework.md`](./docs/evolution-framework.md)) — automation by default, human approval as fallback, every mechanism ships with a kill-switch, degraded fallback and audit exit.

## Four layers

| Layer | Content | Location |
|---|---|---|
| **bundle** | `@agint/host`: plugins + mount patches | `package.json` + `cordis.patch.yml` |
| **preset** | Zhinjin persona + tool set + skills (`agint`) | `presets/agint/` |
| **plugin** | 37 mounted plugins in 9 groups | `plugins/agint-*/` |
| **data** | Memory / rules / metrics / dreams / reviews (runtime, not tracked) | — |

## Install

Prerequisites: Node.js `^24.22.3 || >=26.13.1` · python3 · bash · `dsh` `>=0.2.2-0 <0.4.0` ([`VERSION`](./VERSION)) · target profile initialized.

**Recommended: install via npm** (requires bash + python3; without bash, `agint init` prints manual steps and exits 2):

```sh
npm i -g @agint/host
agint init --profile=desktop     # use desktop for the desktop app, web for web
agint verify --profile=desktop
```

Source install (for plugin development or modifying plugins):

```sh
git clone https://github.com/Anmulzhao/DSH-AGINT.git ~/projects/AGINT && cd ~/projects/AGINT
./install/install.sh --profile=desktop
```

**Restart the target profile** after install (bundle/profile layers do not hot-reload); uninstall with `./install/uninstall.sh`. One preset serves all profiles: `$DSH_HOME/.agent-presets/agint/` holds a single copy, 25 tool rows anchor to `.agint-bundle/plugins/`, and each target is verified.

Hard rules: ① always name the exact version when upgrading `dsh`; ② the package's `node_modules` is a junction to official `dsh` — `rm -rf` deletes it, keep it on uninstall; ③ install succeeds but nothing loads ⇒ check `dsh.profile.bundles` registration (step 3.5); ④ `!!js` in `cordis.patch.yml` must be a scalar — run `node bin/check-patch-yaml.mjs` after editing. Troubleshooting: [`docs/dsh-integration.md`](./docs/dsh-integration.md); containers: [`docker/`](./docker/).

## Checks and release

After changing plugins run in order: `node bin/check-patch-yaml.mjs` → `check-wiring.mjs` → `check-dsh-compat.mjs` → `check-boundary.mjs` (other scripts under `bin/`).

Release: bump `version` in `package.json` → update `## 当前` in `VERSION` → push `main` → create a GitHub Release (tag `v<version>`). The Release triggers `.github/workflows/publish.yml`: verify tag/version → `check-publish-safety.mjs` → `npm publish --access public --tag latest`. Prerequisite: `NPM_TOKEN` in Secrets (granular token scoped to `@agint` with publish-only permission, or OIDC). This package does **not** use staged publishing: confirm the npm org has it off before release, otherwise the version stays in staging while the CLI reports success (CI step 9 polls for 5 minutes then fails; empty or 403 `npm stage list`/`org ls` under a granular token is normal).

## Docs map

| What you want | Where |
|---|---|
| Architecture / plugins / dsh integration | [`docs/architecture.md`](./docs/architecture.md) · [`docs/plugins/`](./docs/plugins/) · [`docs/dsh-integration.md`](./docs/dsh-integration.md) |
| Security / capability boundary / known gaps | [`docs/security-boundary.md`](./docs/security-boundary.md) · [`docs/capability-boundary.md`](./docs/capability-boundary.md) · [`docs/known-limitations/`](./docs/known-limitations/) |
| Ops / lessons / evaluation / roadmap | [`docs/operations/`](./docs/operations/) · [`docs/lessons/`](./docs/lessons/) · [`eval/scenarios/`](./eval/scenarios/) · [GitHub Wiki](https://github.com/Anmulzhao/DSH-AGINT/wiki) |

Env vars: `DSH_HOME` (data root, default `$HOME/.dsh`) · `AGINT_PROFILE` (target profile for `install.sh`, default `web`) · `AGINT_HOME` (**two meanings**: source root for the installer, data root for plugins — setting it wrong writes data into the repo; see `docker/entrypoint.sh`). License: [MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE) (source-available, not OSI open source; excludes Anthropic, its affiliates, and Claude products from using this Work)
