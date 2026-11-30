import { cached, TTL } from './cache.mjs'
import { getDb } from './db.mjs'
import { mapLimit } from './http.mjs'
import { extractIssueKeys } from './jira.mjs'
import { listRepos, enabledRepos, publicRepo, repoWithPlugin } from './repos.mjs'
import { collateReleases, parsePrefixes } from './versions.mjs'

function describeError (err) {
  return { message: err.message, status: err.status || 502, hint: err.hint || null }
}

/**
 * Attaches the pull requests each commit arrived through. A commit can belong
 * to more than one — typically one into the mainline and one into the release
 * — so the list is ordered by relevance: a PR into the branch being compared
 * wins, then the most recent.
 */
function attachPullRequests (commits, prMap, preferTarget) {
  return commits.map(commit => {
    const prs = [...(prMap.get(commit.commitId) || [])].sort((a, b) => {
      const aMatch = a.targetBranch === preferTarget
      const bMatch = b.targetBranch === preferTarget
      if (aMatch !== bMatch) return aMatch ? -1 : 1
      return b.pullRequestId - a.pullRequestId
    })
    return { ...commit, pullRequests: prs, sourceBranch: prs[0]?.sourceBranch || null }
  })
}

/**
 * Derived after the cache is read, not before, so editing the pattern in
 * Settings re-reads cached commits instead of needing the cache cleared.
 */
function withIssueKeys (commits, pattern) {
  return commits.map(commit => {
    const haystack = [
      commit.message,
      commit.sourceBranch,
      ...(commit.pullRequests || []).map(pr => `${pr.title} ${pr.sourceBranch}`)
    ].filter(Boolean).join('\n')
    return { ...commit, issueKeys: extractIssueKeys(haystack, pattern) }
  })
}

/** One provider-agnostic fetch of a commit range plus its PR metadata. */
async function commitRange (plugin, coords, { base, target }) {
  const [commits, counts] = await Promise.all([
    plugin.listCommitsBetween(coords, { base, target }),
    plugin.capabilities.diffCounts
      ? plugin.diffCounts(coords, { base, target }).catch(() => null)
      : null
  ])

  let prMap = new Map()
  if (plugin.capabilities.pullRequests) {
    prMap = await plugin
      .pullRequestsForCommits(coords, commits.map(c => c.commitId), { commits })
      .catch(() => new Map())
  }
  return { commits: attachPullRequests(commits, prMap, target), counts }
}

function decorate (plugin, coords, commits) {
  return commits.map(c => ({ ...c, url: plugin.commitWebUrl(coords, c.commitId) }))
}

export async function branchesFor (repoId, { refresh = false } = {}) {
  const { repo, plugin } = await repoWithPlugin(repoId)
  const { value, cached: fromCache, at } = await cached(
    `refs:${repo.id}`,
    refresh ? 0 : TTL.refs,
    () => plugin.listBranches(repo.coords)
  )
  return {
    repo: await publicRepo(repo),
    branches: value,
    cached: fromCache,
    fetchedAt: new Date(at).toISOString()
  }
}

/** Branches from every enabled repo, tolerating per-repo failures. */
async function allBranches ({ refresh = false } = {}) {
  const repos = await enabledRepos()
  return Promise.all(repos.map(async repo => {
    const summary = await publicRepo(repo)
    try {
      const { plugin } = await repoWithPlugin(repo.id)
      const { value } = await cached(`refs:${repo.id}`, refresh ? 0 : TTL.refs,
        () => plugin.listBranches(repo.coords))
      // The web URL is derived after the cache so a provider URL change does
      // not need the cached branch list cleared.
      return {
        repoId: repo.id,
        repo: summary,
        branches: value.map(branch => ({ ...branch, url: plugin.branchWebUrl(repo.coords, branch.name) }))
      }
    } catch (err) {
      return { repoId: repo.id, repo: summary, branches: [], error: describeError(err) }
    }
  }))
}

export async function releaseOverview ({ refresh = false } = {}) {
  const db = await getDb()
  const configured = db.data.settings.releaseBranchPrefix
  const prefixes = parsePrefixes(configured)
  const perRepo = await allBranches({ refresh })
  return {
    // `prefix` stays as the raw setting so older callers keep working.
    prefix: configured,
    prefixes,
    repos: perRepo.map(r => ({ ...r.repo, error: r.error || null, branchCount: r.branches.length })),
    releases: collateReleases(perRepo, prefixes),
    errors: perRepo.filter(r => r.error).map(r => ({ repo: r.repo.name, ...r.error }))
  }
}

/**
 * Active pull requests from every registered repository, with one result per
 * repo so a bad credential or a rate limit on one of them cannot hide the rest.
 *
 * This includes disabled repositories: the enable switch only scopes release
 * comparisons, and a PR can still need attention on a repo that is not part of
 * the release currently being prepared.
 */
export async function activePullRequests ({ refresh = false } = {}) {
  const repos = await listRepos()

  // Repos are independent, but a large install would otherwise fan out one
  // provider request per repo at once. Four at a time keeps a GitHub rate-limit
  // failure local rather than turning it into a stampede.
  const results = await mapLimit(repos, 4, async repo => {
    const summary = await publicRepo(repo)
    try {
      const { plugin } = await repoWithPlugin(repo.id)
      if (!plugin.capabilities.pullRequestList || typeof plugin.listPullRequests !== 'function') {
        const err = new Error(`${plugin.name} cannot list pull requests`)
        err.status = 400
        err.hint = 'The provider plugin does not expose an active pull-request listing.'
        throw err
      }

      const { value, cached: fromCache, at } = await cached(
        `pulls:v2:${repo.id}`,
        refresh ? 0 : TTL.pullRequests,
        () => plugin.listPullRequests(repo.coords)
      )

      const pullRequests = [...value].sort((a, b) => {
        const byAge = String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
        return byAge || b.pullRequestId - a.pullRequestId
      }).map(pr => ({
        ...pr,
        // Whoever is signed in comes first, so a long reviewer list cannot push
        // "you" below the fold.
        reviewers: [...(pr.reviewers || [])].sort((a, b) =>
          Number(b.isCurrentUser) - Number(a.isCurrentUser) ||
          String(a.name || '').localeCompare(String(b.name || ''))
        )
      }))

      return {
        repoId: repo.id,
        repo: summary,
        status: 'ok',
        pullRequests,
        cached: fromCache,
        fetchedAt: new Date(at).toISOString()
      }
    } catch (err) {
      return { repoId: repo.id, repo: summary, status: 'error', ...describeError(err) }
    }
  })

  return {
    repos: results,
    total: results.reduce((sum, result) => sum + (result.pullRequests?.length || 0), 0),
    fetchedAt: new Date().toISOString()
  }
}

/**
 * Compares across repos. `base` and `target` are the fallback ref names;
 * `baseByRepo` / `targetByRepo` name the branch per repo, because a repository
 * may keep its releases behind a different prefix (`release/1.2.3` in one,
 * `feature/release-1.2.3` in another).
 */
export async function compareAcrossRepos ({ base, target, baseByRepo, targetByRepo, repoIds, refresh = false }) {
  const perRepo = await allBranches({ refresh })
  const wanted = repoIds?.length ? perRepo.filter(r => repoIds.includes(r.repoId)) : perRepo
  const db = await getDb()

  const results = await Promise.all(wanted.map(async entry => {
    const { repo, branches, error } = entry
    if (error) return { repo, status: 'error', ...error }

    const repoBase = baseByRepo?.[repo.id] || base
    const repoTarget = targetByRepo?.[repo.id] || target
    const names = new Set(branches.map(b => b.name))
    const hasBase = names.has(repoBase)
    const hasTarget = names.has(repoTarget)
    if (!hasBase || !hasTarget) {
      return {
        repo,
        status: 'skipped',
        reason: !hasBase && !hasTarget
          ? 'Neither branch exists here'
          : `Missing ${!hasBase ? repoBase : repoTarget}`
      }
    }

    const tip = name => branches.find(b => b.name === name).objectId
    try {
      const { repo: stored, plugin } = await repoWithPlugin(repo.id)
      // Keyed by both tip SHAs, so a cached range can never be stale.
      const key = `range:v3:${repo.id}:${tip(repoBase)}..${tip(repoTarget)}`
      const { value, cached: fromCache, at } = await cached(key, refresh ? 0 : TTL.range,
        () => commitRange(plugin, stored.coords, { base: repoBase, target: repoTarget }))

      return {
        repo,
        status: 'ok',
        cached: fromCache,
        fetchedAt: new Date(at).toISOString(),
        base: repoBase,
        target: repoTarget,
        baseTip: tip(repoBase),
        targetTip: tip(repoTarget),
        baseUrl: plugin.branchWebUrl(stored.coords, repoBase),
        targetUrl: plugin.branchWebUrl(stored.coords, repoTarget),
        counts: value.counts,
        commits: decorate(plugin, stored.coords,
          withIssueKeys(value.commits, db.data.settings.issueKeyPattern))
      }
    } catch (err) {
      return { repo, status: 'error', ...describeError(err) }
    }
  }))

  return { base, target, results }
}

/** Two arbitrary refs in one repo, in both directions — the cherry-pick view. */
export async function compareRefs ({ repoId, left, right, refresh = false }) {
  const { repo, plugin } = await repoWithPlugin(repoId)
  const db = await getDb()

  const side = async (base, target) => {
    const { value } = await cached(
      `pair:v3:${repo.id}:${base}..${target}`,
      refresh ? 0 : TTL.refs,
      () => commitRange(plugin, repo.coords, { base, target })
    )
    return decorate(plugin, repo.coords, withIssueKeys(value.commits, db.data.settings.issueKeyPattern))
  }

  const [leftOnly, rightOnly, counts] = await Promise.all([
    side(right, left),   // in left, not in right
    side(left, right),   // in right, not in left
    plugin.capabilities.diffCounts
      ? plugin.diffCounts(repo.coords, { base: left, target: right }).catch(() => null)
      : null
  ])

  return {
    repo: await publicRepo(repo),
    left: { ref: left, url: plugin.branchWebUrl(repo.coords, left), commits: leftOnly },
    right: { ref: right, url: plugin.branchWebUrl(repo.coords, right), commits: rightOnly },
    counts
  }
}

export const CHERRY_PICK_MODES = ['branch', 'pr', 'auto']

/**
 * Lands selected commits on `ontoRef`. Azure's cherry-pick API can only write
 * to a new branch, so "onto the target" is three steps, and `mode` says how far
 * down them to go:
 *
 *   branch  the topic branch only; you raise the PR (the original behaviour)
 *   pr      also open a pull request from it into `ontoRef`
 *   auto    also set that PR to auto-complete, so it merges once policies pass
 *
 * Anything past `branch` is best-effort: the topic branch is the durable
 * result, so a failure to open or complete the PR is reported alongside it
 * rather than thrown away, and the commits are never lost.
 */
export async function cherryPick ({ repoId, commitIds, ontoRef, topicBranch, mode = 'branch' }) {
  const { repo, plugin } = await repoWithPlugin(repoId)
  if (!plugin.capabilities.cherryPick) {
    const err = new Error(`${plugin.name} has no cherry-pick API`)
    err.status = 400
    err.hint = 'Copy the git commands from the dialog and run them locally instead.'
    throw err
  }
  if (!CHERRY_PICK_MODES.includes(mode)) {
    const err = new Error(`Unknown cherry-pick mode "${mode}"`)
    err.status = 400
    throw err
  }
  if (mode !== 'branch' && !plugin.capabilities.pullRequestWrites) {
    const err = new Error(`${plugin.name} cannot open pull requests from this console`)
    err.status = 400
    err.hint = 'Use "topic branch only" and raise the pull request yourself.'
    throw err
  }

  const generated = topicBranch || `cherry-pick/${ontoRef.replace(/[^\w.-]+/g, '-')}-${Date.now().toString(36)}`
  const pick = await plugin.createCherryPick(repo.coords, { commitIds, ontoRef, topicBranch: generated })
  if (mode === 'branch') return { ...pick, mode, pullRequest: null }

  try {
    await plugin.waitForCherryPick(repo.coords, pick.cherryPickId)

    let pullRequest = await plugin.createPullRequest(repo.coords, {
      sourceRef: generated,
      targetRef: ontoRef,
      title: `Cherry-pick ${commitIds.length} commit(s) into ${ontoRef}`,
      description: [
        `Applied by the deploy console from ${generated}.`,
        '',
        'Cherry-picking rewrites each commit, so these arrive on the target with new',
        'commit ids. Comparing the two branches afterwards will still show the originals',
        'as "missing" until the source branch itself is merged.',
        '',
        ...commitIds.map(id => `- ${id.slice(0, 10)}`)
      ].join('\n')
    })

    if (mode === 'auto') {
      pullRequest = await plugin.setPullRequestAutoComplete(repo.coords, pullRequest.pullRequestId)
    }
    return { ...pick, mode, pullRequest, warning: null }
  } catch (err) {
    return {
      ...pick,
      mode,
      pullRequest: null,
      warning: {
        message: `The commits are on ${generated}, but the pull request step failed: ${err.message}`,
        hint: err.hint || 'Raise the pull request from that branch yourself.'
      }
    }
  }
}

/**
 * Merges a whole source branch into the target with a real merge, so the source
 * commits keep their ids and stop showing as "missing". Fast-forwards when the
 * target is behind and otherwise asks the provider for one merge commit; either
 * way no pull request is created.
 */
export async function mergeSourceBranch ({ repoId, sourceRef, targetRef }) {
  const { repo, plugin } = await repoWithPlugin(repoId)
  if (!plugin.capabilities.mergeRefs || typeof plugin.mergeSourceInto !== 'function') {
    const err = new Error(`${plugin.name} cannot merge branches directly`)
    err.status = 400
    err.hint = 'Open a pull request instead, or run the merge locally with the git commands in the dialog.'
    throw err
  }
  if (!sourceRef || !targetRef || sourceRef === targetRef) {
    const err = new Error('Pick two different branches to merge')
    err.status = 400
    throw err
  }
  let result
  try {
    result = await plugin.mergeSourceInto(repo.coords, {
      sourceRef,
      targetRef,
      comment: `Merge ${sourceRef} into ${targetRef}`
    })
  } catch (err) {
    // Branch policy can refuse the ref update that lands the merge. The same
    // branch move is allowed through a pull request, so mark the failure as
    // actionable and carry what the fallback needs.
    if (err.code === 'branch-policy') {
      const reason = err.hint || null
      err.code = 'direct-merge-blocked'
      err.status = 409
      err.hint = `Branch policy requires a pull request to update ${targetRef}. ` +
        `Open one from ${sourceRef} into ${targetRef} instead, or run the merge locally.`
      err.details = {
        provider: plugin.id,
        sourceRef,
        targetRef,
        reason,
        pullRequestFallback: Boolean(
          plugin.capabilities.pullRequestWrites && typeof plugin.createPullRequest === 'function'
        )
      }
    }
    throw err
  }
  return { sourceRef, targetRef, ...result }
}

/**
 * Opens a pull request from sourceRef into targetRef without rewriting either
 * branch. This is the supported path when a provider's branch policy refuses a
 * direct merge: completing the PR merges the whole branch, so the source
 * commits keep their ids.
 */
export async function openPullRequest ({ repoId, sourceRef, targetRef, title, description }) {
  const { repo, plugin } = await repoWithPlugin(repoId)
  if (!plugin.capabilities.pullRequestWrites || typeof plugin.createPullRequest !== 'function') {
    const err = new Error(`${plugin.name} cannot open pull requests from this console`)
    err.status = 400
    err.hint = 'Open the pull request in the provider, or run the merge locally with the git commands in the dialog.'
    throw err
  }
  if (!sourceRef || !targetRef || sourceRef === targetRef) {
    const err = new Error('Pick two different branches for the pull request')
    err.status = 400
    throw err
  }
  const pullRequest = await plugin.createPullRequest(repo.coords, {
    sourceRef,
    targetRef,
    title: title || `Merge ${sourceRef} into ${targetRef}`,
    description: description ||
      `Opened from the Hermit console. Complete this with a merge commit (not a squash) to keep the original commit ids.`
  })
  return { sourceRef, targetRef, repo: await publicRepo(repo), pullRequest }
}
