/**
 * Release branches in these repos are mostly `release/<semver>` but not all:
 * there are date branches (release/2025-05-02) and ticket branches
 * (release/PROJ-96-file-upload). Sorting has to keep those visible rather
 * than dropping them, so non-semver names sort after semver ones.
 */
const SEMVER = /^(\d+)\.(\d+)(?:\.(\d+))?(?:[.\-_+](.+))?$/

export function parseVersion (name) {
  const match = SEMVER.exec(name)
  if (!match) return { name, semver: false, parts: [], suffix: null }
  return {
    name,
    semver: true,
    parts: [Number(match[1]), Number(match[2]), Number(match[3] || 0)],
    suffix: match[4] || null
  }
}

/** Newest first. */
export function compareVersions (a, b) {
  const va = parseVersion(a)
  const vb = parseVersion(b)
  if (va.semver !== vb.semver) return va.semver ? -1 : 1
  if (va.semver) {
    for (let i = 0; i < 3; i++) {
      if (va.parts[i] !== vb.parts[i]) return vb.parts[i] - va.parts[i]
    }
    // A plain x.y.z outranks x.y.z_outage and similar variants.
    if (!va.suffix && vb.suffix) return -1
    if (va.suffix && !vb.suffix) return 1
  }
  return String(b).localeCompare(String(a), undefined, { numeric: true })
}

const DEFAULT_PREFIX = 'release/'

/**
 * Settings hold the prefixes as one comma- or semicolon-separated string, but
 * callers may pass an array (or a single prefix). A cleared field still means
 * `release/` — otherwise every branch would suddenly become a release.
 */
export function parsePrefixes (value) {
  const parts = Array.isArray(value) ? value : String(value ?? '').split(/[,;]/)
  const prefixes = [...new Set(parts.map(part => String(part).trim()).filter(Boolean))]
  return prefixes.length ? prefixes : [DEFAULT_PREFIX]
}

/**
 * The configured prefix a branch belongs to, or null. Longest match wins, so a
 * nested prefix such as `feature/release-` outranks a broader `feature/`.
 */
export function matchPrefix (branch, prefixes) {
  const ordered = [...parsePrefixes(prefixes)].sort((a, b) => b.length - a.length)
  return ordered.find(prefix => branch.startsWith(prefix)) || null
}

/**
 * Collapses per-repo branch lists into one release list:
 *   [{ version, branch, prefix, repos: [repoId], missing: [repoId], tips, urls, branches }]
 *
 * `tips`, `urls` and `branches` are keyed by repo id so a caller can show, per
 * repository, which branch carries the release and where it points. `branch`
 * and `prefix` describe the first branch that produced the version; the same
 * version can sit behind different prefixes in different repositories, so the
 * per-repo `branches` map is authoritative.
 */
export function collateReleases (perRepo, prefixes) {
  const byVersion = new Map()
  const allRepoIds = perRepo.map(r => r.repoId)

  for (const { repoId, branches, error } of perRepo) {
    if (error) continue
    for (const branch of branches) {
      const prefix = matchPrefix(branch.name, prefixes)
      if (!prefix) continue
      const version = branch.name.slice(prefix.length)
      // A branch named exactly like the prefix has no version to show.
      if (!version) continue
      if (!byVersion.has(version)) {
        byVersion.set(version, { version, branch: branch.name, prefix, repos: [], tips: {}, urls: {}, branches: {} })
      }
      const entry = byVersion.get(version)
      entry.repos.push(repoId)
      entry.tips[repoId] = branch.objectId
      entry.urls[repoId] = branch.url || null
      entry.branches[repoId] = branch.name
    }
  }

  return [...byVersion.values()]
    .map(entry => ({
      ...entry,
      missing: allRepoIds.filter(id => !entry.repos.includes(id)),
      isSemver: parseVersion(entry.version).semver
    }))
    .sort((a, b) => compareVersions(a.version, b.version))
}

/** The next release down from `version`, used to preselect a comparison base. */
export function previousRelease (versions, version) {
  const semver = versions.filter(v => parseVersion(v).semver)
  const index = semver.indexOf(version)
  return index !== -1 && index + 1 < semver.length ? semver[index + 1] : null
}
