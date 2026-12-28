# renovate-config

Dependency updates for the stefgo repositories: one shared
[Renovate](https://docs.renovatebot.com/) preset and one runner that serves every
connected repository. It replaces a copied `dependabot.yml` and a separate merge
workflow in each repository.

## What it does

- **Runs** once a day shortly after midnight (Europe/Berlin), and once more on
  Monday at noon. GitHub starts it hours late.
- **Proposes** updates once a week, on Monday's run, as pull requests: the minor
  and patch updates of the running system in one, all other minor and patch
  updates in a second, each major update in its own.
- **Merges** a pull request itself, squashed, on the first run after *every*
  check on it is green — usually Tuesday's. A red pull request stays open for a human, and so do an update of
  the Python or Node version — in a workflow, in `.nvmrc` or in a Dockerfile — and
  a major update of the running system.
- **Waits** three days before it takes a release of an npm or Python package, an action
  or a pre-commit hook. Docker images and security updates do not wait.
- **Pins** every action to a commit, with the version in a comment behind it.
- **Covers** GitHub Actions, npm, Python requirements, pre-commit hooks and, in
  the React projects, Dockerfiles and Compose files.
- **Makes an update of the running system releasable:** an npm `dependency`
  (not a `devDependency`) and the base image of a shipped Dockerfile (not `*.dev`)
  are committed as `fix(deps): …`, so `bump: auto` releases them as a patch, and noted in `.release/next.md`, so the release is
  not refused for want of a hand-written part. Everything else stays
  `ci(deps): …` (single action updates) or `chore(deps): …` and cuts no release.
- **Brings `dev` on to `main`** in the React projects, once a day, while `dev` is
  ahead by green updates only (see [From dev to main](#from-dev-to-main)).
- **Releases the updates** of the applications on Thursdays as a patch, when
  `main` holds green `fix(deps)` of the bot alone since the last release (see
  [Releases of dependency updates](#releases-of-dependency-updates)).
- Opens a pull request for a **security update** right away, outside the Monday
  window, as soon as GitHub or [osv.dev](https://osv.dev) reports a vulnerable
  version of a dependency a package file names, labelled `security`.
- **Refreshes the lock files** every Monday, in every repository, as a
  `chore(deps)` that cuts no release: that is what fixes a vulnerability in a
  package that only comes in through another one (see
  [The lock file refresh](#the-lock-file-refresh)).
- Keeps a **Dependency Dashboard** issue in each repository: pending, blocked and
  scheduled updates and the vulnerabilities still open, with checkboxes to start
  one right away.
- Keeps **one Dependency Overview** issue here, pinned, across all repositories:
  what waits for a human at the top, a row per repository below (see
  [The overview](#the-overview)).

## Files

| File | Purpose |
|---|---|
| `default.json` | The shared preset every repository extends |
| `react.json` | The preset of the React projects, on top of `default.json` |
| `scripts/release-note.mjs` | Writes an update of the running system into the project's `.release/next.md` |
| `scripts/promote.mjs` | Moves `main` of the React projects to `dev` |
| `scripts/release.mjs` | Starts the patch release of a project whose `main` holds updates of the bot alone |
| `scripts/run-all.mjs` | Takes one repository through all steps with a single start |
| `scripts/images.mjs` | Finds the vulnerabilities a release would remove from the released images |
| `scripts/overview.mjs` | Writes the Dependency Overview issue |
| `scripts/rebuild.mjs` | Starts the regular image build of a quiet repository and waits for it |
| `.github/workflows/renovate.yml` | The runner, daily, twice on Monday, and on demand |
| `.github/workflows/overview.yml` | The overview, after every run of the runner and on demand |
| `.github/workflows/rebuild.yml` | The regular image builds of keepalived and samba-ad |
| `.github/workflows/ci.yml` | Tests the scripts and validates the presets |
| `renovate.json` | This repository's own config, so the runner's actions stay current too |

### Why the preset looks the way it does

- `platformAutomerge: false` — no repository requires a check before a merge, so
  GitHub's native auto-merge would merge at once without waiting for one.
  Renovate checks the status itself and merges on its next run. The branch rules
  there only forbid deleting and force-pushing
  (see [Connecting a repository](#connecting-a-repository)).
- `semanticCommitType: chore` for npm, pip and pre-commit — a `fix` commit cuts a
  patch release, and a build tool, a test or a linter changes nothing a user
  runs. The runtime rule below makes what does reach the running system a `fix`.
- The runtime rule — npm `dependencies` and the base images of the Dockerfiles
  that are shipped. They end up in the image (after
  `npm prune --omit=dev`) or in a card's bundle, so an update of them is a change
  a user gets and is worth a release: `fix(deps)`. The stefgo release workflow
  refuses a release whose `.release/next.md` is empty, though, so a postUpgradeTask
  runs `scripts/release-note.mjs` before Renovate commits, and the update arrives
  together with its line:
  ```markdown
  ### Dependency updates

  - `fastify` 5.6.1 → 5.7.0
  - `node` image 22 → 24
  ```
  A dependency already listed keeps the version it came from and takes the new
  target, so the list does not grow until the next stable release empties the
  file. The script only writes what is runtime by the same condition as the rule:
  the Node major also carries `.nvmrc` and `@types/node`, and those stay out. In a
  branch that mixes, the highest type wins (`fix` over `chore`). A repository
  without `.release/next.md` is left alone. Hand-written text in the file stays as
  it is; the section is kept at its place or added at the end.
- The run is set for 00:17, not for noon — GitHub starts a scheduled run late,
  between 2 and 22 hours in November and December 2026. Set for noon, 10 of 53
  runs began on the next day, and a Monday lost that way is a week without
  updates. From midnight on, all of them would have kept their day. The second run
  on Monday at 12:17 is for a first one GitHub leaves out altogether; after a good
  first run it finds little to do. Thursday has none: it could start a second
  release.
- `prHourlyLimit: 0` — Renovate opens two pull requests an hour by default, made
  for a runner that comes by every hour. Here it was two a week: whatever came
  after them, the lock file refresh last of all, waited for the next Monday.
- No automerge for the Python and Node versions, wherever they are set — the
  workflows (`setup-python`, `setup-node`), `.nvmrc`, a Dockerfile's base image
  (`node:22-bookworm`). They follow what Home Assistant, the card toolchain and
  a package's `engines` support, not the newest release, and a Node major in
  the image without the others is a project half moved. The pull request is
  opened and waits for a human.
- No automerge for a major update of the running system (an npm `dependency`, the
  base image of a shipped Dockerfile) — it can change what the tests do not cover,
  and would reach the users as a patch release. That holds for a security update
  too. The overview lists the pull request under *Needs you*: read the release
  notes (*Compare Source* where they are empty), then *Squash and merge*. The
  commit stays the bot's, so `dev` to `main` and the release go on by themselves.
  Left open it holds nothing else; closed, Renovate does not propose this major
  again. Build tools, npm itself and actions stay automatic.
- `minimumReleaseAge: 3 days` for npm, Python packages, actions and pre-commit hooks — a hijacked maintainer account publishes
  a release that is usually found and pulled within hours. Three days keep it
  out at the cost of a slightly later update; with the Monday window most
  releases are older than that anyway. Security updates ignore the wait. Docker
  images do not wait: GHCR names no release date, and Renovate holds an update
  without one for good.
- Actions pinned to a commit (`helpers:pinGitHubActionDigestsToSemver`) — a tag can be
  moved, and then foreign code runs at once, without a pull request. The full
  version in the comment keeps the updates in the weekly group. Three stay on
  their ref: `stefgo/**`, because moving `v1` is how the own workflows are
  distributed, and `hacs/action` and `home-assistant/actions`, which only start a
  container image that moves anyway. The first pin does not wait, it freezes
  what runs already.
- No automerge for another commit under the same version (`digest`) — somebody
  moved a published tag. Renovate ages it by the date of the version, so the
  wait does not keep it out; a human has to look.
- The runner's Renovate is held at a full version (`renovate-version` in
  `renovate.yml`, the same in `ci.yml`) — the action would start the moving image
  `renovate:45`, which gets the app's token. `renovate.json` keeps it current.
- Python held below 3.15 in the workflows — Home Assistant decides the Python
  its test package installs on, and on a Python it has left behind pip quietly
  resolves an old Home Assistant instead of failing. The bound moves when HA
  moves; the ruff and mypy target versions in each repository stay at the
  oldest Python its supported HA releases run on.
- `rangeStrategy: replace` for pip — the test requirements are open ranges (`>=`);
  an update inside the range needs no pull request.
- Two groups for the minor and patch updates, runtime and development —
  Renovate merges a single pull request per run and then stops, so the rest go
  against the new base branch on the next one. With a daily run, six separate
  pull requests took six days; the two groups take two. They are kept apart
  because the runtime group is a `fix` that writes the release notes and the
  development group is neither — in one group, every `eslint` update would cut a
  release. If an update in a group breaks the checks, the whole group waits for a
  human. Major updates stay separate so each can be judged on its own. The Python
  and Node versions stay out of both groups, because they are merged by hand and
  would hold everything else back. The development group is committed as
  `chore(deps)`, since it mixes action updates with the rest.

### The lock file refresh

Renovate fixes a vulnerability only in a dependency a `package.json` names; one
that comes in through another package (`cross-spawn` through a build tool,
`postcss-selector-parser` through `tailwindcss`) is fixed by nothing else. So the
lock files of every repository are refreshed every Monday (`lockFileMaintenance`),
merged like any other pull request once it is green. The refresh takes the newest
version every range allows, so such a fix arrives within a week. It cannot apply
the three-day wait of `minimumReleaseAge`. The schedule is set to `on monday`
because the default (`before 4am on monday`) is over when a run starts late.

It is a `chore(deps)`, not part of the runtime rule: refreshed locks every week
would otherwise cut a patch release of every project every week, most of them
for a build tool. An update of a runtime dependency a `package.json` names,
security update or not, is still a `fix(deps)`. A vulnerability whose fix no
range allows stays open and shows in the overview, where it needs an `overrides`
entry or a major update by hand.

The refresh fixes `main`, not what people run: it cuts no release, and the alert on
GitHub is gone while the released image still has the old package. So the overview
looks at the images themselves ([The released images](#the-released-images)).

### The React projects (`react.json`)

dns-provider-manager and its siblings are npm workspaces that ship a container
image, and they share two more rules:

- **Updates go to `dev`**, not `main` (`baseBranchPatterns`). `dev` takes every
  change first; a push there builds the developer image and runs its smoke test,
  so a bad update breaks that image instead of the released one. Renovate still
  reads the repository's config from the default branch.
- **Tailwind CSS 3 stays below 4** (`allowedVersions`). Version 4 is a migration,
  not an update: the PostCSS plugin moved to `@tailwindcss/postcss`, the
  configuration moves into the CSS and classes were renamed, so the build of
  a project on 3 fails on it. Minor and patch updates of 3 still arrive. The hold
  applies where `package.json` names a 3 (`matchCurrentValue`): a project moved to 4
  by hand, as `my-banking-manager` is, gets every update. `react-ui-components` has
  to be moved before the projects that use it.

#### From dev to main

Before Renovate starts, the run moves `main` of each React project to `dev`, by
fast forward. What Renovate then merges into `dev` is checked there and follows
on the next run. A project is moved when all of this holds:

- Every commit `dev` is ahead by is the bot's: GitHub names it as the author and
  has signed the commit. A pull request of the bot that a person squashes counts,
  so a Node update goes on to `main` once it is merged by hand.
- At least one check has succeeded on the newest commit, and none is red,
  cancelled or still running.

Otherwise `main` stays as it is and the summary of the run says why. Work of the
maintainer on `dev` therefore holds the project, **including the security updates
that come after it**, until `dev` is merged into `main` by hand: it may be
unfinished, or meant for a beta first.

Checks that hold the project are reported by [the overview](#the-overview) under
*Needs you*: the applications build and start their image only after the merge into
`dev`, so an update can be green in its pull request and red there. Red is reported at
once, no result after a day. Not where the maintainer works on `dev`.

A release puts a commit on `main` and takes `dev` along only while `dev` has
nothing of its own. If an update was on `dev` by then, each branch has a commit the
other lacks. As long as everything on `dev` is the bot's, the run then merges `main`
into `dev` instead; the checks run on the result, and the next run moves `main`. On
a conflict nothing changes and the project is held. The likely one is
`.release/next.md`, which an update of the running system writes and the release
empties: before starting a release by hand, let `dev` to `main` run
(`step: promote`).

Nothing is released by this, but a push to `main` does what it always does there —
in the applications it builds the rolling `:main` image. A run by hand with
`promote_dry_run` only lists what would be moved. The projects are listed in
`PROMOTE_REPOSITORIES` in the workflow and once more in `overview.yml` (a test
compares them).

Everything else comes from `default.json`. The `@stefgo/*` packages they install
from GitHub Packages are reached through the runner (see below).

### Releases of dependency updates

An update of the running system arrives as `fix(deps)` with its line in
`.release/next.md`, so its release is ready but for someone to start it. On
Thursdays (Europe/Berlin), right after `dev` to `main`, the run starts it:
`scripts/release.mjs` starts the project's own `release.yml` on `main` with
`bump: patch` — a bot's commit never raises more than the patch position. A
project is released when all of this holds:

- It has a stable release, and `main` holds at least one `fix(deps)` since.
  `chore(deps)` and `ci(deps)` alone are no reason for a release.
- Every commit since the release is the bot's, signed by GitHub, as for
  [dev to main](#from-dev-to-main). Work of the maintainer — a feature, a fix, a
  merge by hand — holds the project: such a release wants written notes and a
  decision, and is started by hand (*Actions → Create Release*).
- At least one check has succeeded on the newest commit of `main`, and none is
  red, cancelled or still running.
- `dev`, where there is one, has no commit that `main` does not have. The release
  brings `dev` up to its commit only by fast forward; a `dev` ahead would be
  left behind, and may conflict with the release's notes.
- `.release/next.md` has a written part, or the release would be refused.
- No release of the project is running.

Otherwise nothing is started and the summary of the run says why; the overview
shows the same in its column *Release*. Thursday takes most of a week's updates:
Monday opens them, the runs after merge about one a run, and the run after a
merge brings it on to `main`. A run by hand with `step: release` releases on any
day, with `release_dry_run` it only lists what it would start.

The job waits until the releases it started have ended, for half an hour at most,
and the summary says how each ended. Renovate starts after that, so it merges
nothing into `dev` while a release runs.

The projects are listed in `RELEASE_REPOSITORIES` in `renovate.yml` and once more
in `overview.yml` (a test compares them): the applications with images. Not
`react-ui-components` — each release of it is an update, and so a release, in
every application — nor `js-template-engine`, which publishes to npm, nor the
Home Assistant integrations, whose users are shown every release as an update.

## The overview

`scripts/overview.mjs` keeps one issue in this repository, **Dependency
Overview**, pinned. It runs after every run of the runner (`overview.yml`, on
`workflow_run`) and covers every repository the app is installed on, connected
or not: a repository without a renovate config shows its alerts only.

- **Needs you** at the top lists only what Renovate does not settle by itself: a
  red pull request of the bot, one that is merged by hand (Python, Node, a major
  update of the running system), one
  without any check (Renovate never merges it), one Renovate should have merged
  and has not (it cannot build the lock file, green for three days, or open for a
  week), a pull request of someone else, Dependabot included, unless it is a draft
  (once, when it is opened or ready), a dashboard section that waits
  for a decision or reports an error, an alert without a fix, an alert with a fix
  still open after a week (the lock file refresh had its chance), alerts that are
  turned off, a repository that could not be read, a tag the projects use
  that its default branch is ahead of, a release the runner started that failed,
  a project the runner releases whose `fix(deps)` wait behind work of the
  maintainer (once per release tag), a released image with vulnerabilities a new
  release would remove ([see below](#the-released-images)), a `main` and a `dev` that have each had
  commits of their own for two days (a conflict; not where the maintainer works on
  `dev`), a `dev` whose checks keep the bot's updates from `main`, a `main` whose checks
  keep the runner from a release (once per branch, not for every update that follows),
  a workflow GitHub has disabled because the repository had no activity
  for 60 days, and an app that cannot read *Actions*.
- **Repositories** below: the open alerts by severity, the bot's pull requests
  and their checks, what the Dependency Dashboard holds, and the **release**:
  the last one and what waits since. For a project the runner releases it names
  the version and the day (`v1.0.0 · 2 fix(deps) → v1.0.1 on Thu 17.12.`) or why
  it is held; for the others `2 fix(deps), by hand`, `nothing to release` (only
  `chore` and `ci`) or `up to date`.
- What is **new** in *Needs you* since the last run is posted as a comment that
  names the owner, so it notifies. The rest of the issue changes quietly; the
  keys of the last run are kept in a comment at its top.

The repositories need not be watched for this: the comment reaches the owner as a
mention. The title of someone else's pull request is written as plain text, since the
bot publishes it: it can mention nobody and link nowhere.

A run with the step `open` brings no new overview: it runs without automerge and
writes that into the pull requests until the next ordinary run, so all of them would
be listed as merged by hand.

The tags are named in `OVERVIEW_TAGS` in `overview.yml`: today `v1` of
release-workflows. The projects call its workflows `@v1`, and the tag is moved by
hand, so what Renovate merges there reaches them only once it is moved. The item
comes once, when the tag starts to lag, and lists the newest commits.

A repository that cannot be read shows in the issue and turns the run red.
Edits to the issue are overwritten; a closed one is replaced by a new one on the next run.

#### The released images

Before each overview a job of its own scans the images of the released projects with
Trivy (`scripts/images.mjs`), `:latest` and `:main`. A project is listed when
`:latest` has a high or critical vulnerability with a fix that `:main` no longer
has: a release removes exactly these. That covers the Debian packages of the base
image as well, which no alert on GitHub knows. The item comes once per release. To
settle it, write a line in `.release/next.md` and start the release by hand.

What `:main` still has is not listed, a release would not change it, nor is the npm
that comes with the node image, which nothing calls in a container. `:main` is built
on every push, so a fix of the base image shows after the next one, the weekly
refresh at the latest. A scan that failed is listed too, it is not a clean one.

The job gets no secret: the scanner is foreign code, and the images are public. The
images of each project stand in `IMAGES` in `overview.yml`.

## Rebuilding images

GitHub disables the schedules of a public repository after 60 days without
activity. In `keepalived` and `samba-ad` such a schedule kept the image current, and
both change seldom. `rebuild.yml` starts these builds from here instead, where the
updates keep the repository active:

- **samba-ad**, daily: its `rebuild.yml`, which looks for updates and builds the last
  release again only if there are any.
- **keepalived**, on Mondays: its `build.yml`.

The run waits for the build and fails with it, because nobody is notified of a
failed run the app started. By hand: Actions → *Rebuild images* → *Run workflow*.
The app has to be installed on the repository; it need not be connected to
Renovate. A further image goes into `TARGETS` in `scripts/rebuild.mjs` and into
`rebuild.yml` (a test compares them).

## Connecting a repository

1. Add the repository to the GitHub App's installation
   (App → *Install App* → *Configure* → *Only select repositories*).
2. Add `.github/renovate.json5` to the repository:
   ```json5
   {
     extends: ["github>stefgo/renovate-config"],
   }
   ```
   A React project extends `github>stefgo/renovate-config:react` instead.
   Repository-specific rules (groups, held versions) go below `extends`.
3. Remove `.github/dependabot.yml` and any Dependabot merge workflow.
4. Add the repository to `CONNECTED_REPOSITORIES` in the workflow and to the
   options of its input `repository` (a test compares the two), and a React
   project to `PROMOTE_REPOSITORIES` as well, in both workflows. A project the runner is to release
   goes into `RELEASE_REPOSITORIES` and `OVERVIEW_RELEASE_REPOSITORIES`, and its
   images into `IMAGES` in `overview.yml`.
5. Turn on *Dependabot alerts* and leave *Dependabot security updates* off
   (see [Setup of the runner](#setup-of-the-runner)).
6. Add a branch rule for the default branch, and for `dev` where updates go there,
   that forbids deleting and force-pushing (*Settings → Rules → Rulesets*), as every
   public repository has. Not more: a rule that asks for a pull request would
   stop `dev` to `main`, which pushes, and that rule or one that asks for a check
   would stop the release, which pushes a commit of its own. A private repository
   needs GitHub Pro for rules, so `vps-zeus` has none.

Renovate merges only what a check has passed: a repository whose pull requests
start no workflow gets its updates proposed, never merged, and they show in the
overview. A repository with a `dev` branch that is not a React project names
`baseBranchPatterns: ["dev"]` in its own config and brings `dev` on to `main` by
hand, as before.

A repository without a renovate config is skipped, so removing the file
disconnects it.

## Setup of the runner

The runner authenticates as a GitHub App, not with `GITHUB_TOKEN`: pull requests
opened with `GITHUB_TOKEN` start no workflows, so their checks would never run.

- **App permissions** (repository): Contents, Pull requests, Issues, Workflows,
  Commit statuses and Actions read & write; Checks, Dependabot alerts and
  Metadata read. Renovate itself asks for all of these but Actions, and only for
  the repositories of the run: the chosen one, or the list of
  `CONNECTED_REPOSITORIES`. A repository on that list the app is not installed on
  fails the whole run. The overview asks for a token with only the reading ones and
  Issues. Actions starts the releases and the [image builds](#rebuilding-images) and shows the overview whether one runs or
  failed; without it the releases fail on Thursdays and the overview says so under
  *Needs you*, the rest goes on. No webhook. Without *Dependabot alerts*
  Renovate cannot see a vulnerability and opens no security update. Without
  write access to *Commit statuses* it cannot set the status `minimumReleaseAge`
  brings: it pushes the branch, stops with
  "Repository has changed during renovation" and never opens the pull request.
  Security updates do not wait and still arrive, so the gap is easy to miss.
- **This repository:** variable `RENOVATE_CLIENT_ID` (the app's Client ID) and
  secret `RENOVATE_APP_PRIVATE_KEY` (a private key generated for the app).
- **GitHub Packages:** the npm registry there asks for a token even for a public
  package. The runner hands Renovate its own `GITHUB_TOKEN` (`packages: read`),
  as a host rule for the lookups and as `NPM_TOKEN` for the lock file update.
  If an `@stefgo/*` package ever becomes private, a classic PAT with
  `read:packages` takes its place.
- **The release note script:** Renovate runs in a container and clones the
  repositories there, so the job checks out `scripts/` and mounts it at
  `/opt/renovate-config/scripts` (`docker-volumes`, next to the default
  `/tmp:/tmp`). `RENOVATE_ALLOWED_COMMANDS` admits exactly
  `node /opt/renovate-config/scripts/release-note.mjs` and nothing else; it runs
  without a shell. A change to the script reaches every repository on the next run.
- In a connected repository, turn off *Dependabot security updates*
  (*Settings → Code security*) and leave *Dependabot alerts* on: the alerts are
  what Renovate reads, and the security updates would be a second pull request
  for the same fix.

## Running it by hand

*Actions → Renovate → Run workflow*. Without a choice the run does what the daily
one does. The inputs narrow it:

- **`repository`** — only this one, instead of all of them.
- **`step`** — only a part of the run:

  | Step | What it does |
  |---|---|
  | `default` | `dev` to `main`, the releases on Thursdays, then Renovate, as every day |
  | `open` | Renovate opens and updates pull requests and merges none |
  | `merge` | Renovate without `dev` to `main`: merges what is green, and may open new pull requests |
  | `promote` | Only `dev` to `main` |
  | `release` | Only the releases, on any day |
  | `all` | `open`, `merge` and `promote` in turn, see below |

- **`ignore_schedule`** — open updates now instead of on Monday. The three days a release
  has to wait still apply. For single updates, tick them in the repository's
  Dependency Dashboard issue instead; the next run opens them.
- **`promote_dry_run`** — only show what `dev` to `main` would move. Renovate
  itself runs as usual and merges.
- **`release_dry_run`** — only show which releases would be started.
- **`logLevel`** — `debug` for the full log.

```bash
gh workflow run renovate.yml -R stefgo/renovate-config \
  -f repository=stefgo/react-ui-components -f step=all -f ignore_schedule=true
```

### All steps with one start

`step: all` takes a single repository the whole way. It starts the steps as runs of
the same workflow and waits for the checks in between:

1. `open`, then wait until no check on the bot's pull requests is running.
2. `merge` while one of them is green and the last round has moved something.
   Renovate merges about one per run and rebuilds the others, hence the rounds. A
   red pull request stays open and holds nothing; one that is merged by hand (a
   Node or runtime major) costs a round without effect.
3. Wait for the checks on `dev`, then `promote`, under the same conditions as
   [every day](#from-dev-to-main); once more after the checks if that only merged
   `main` into `dev`. A repository without `dev` ends after step 2,
   with the updates on its default branch.

It stops, red and without moving `main`, when a step fails or is cancelled, after
12 rounds, or after 50 minutes (the app token is valid for an hour). Starting it
again goes on from there. Cancelling it does not cancel the step that is running.
The summary links every step and names the pull requests that stay open.

The queue keeps a single waiting run: a start by hand can take the place of the
daily run if that is still waiting. `all` starts a step again that was replaced
this way, the daily run is to be started again by hand.
