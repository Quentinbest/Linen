import type { CatalogCategory, CatalogEntry, CatalogEntryView, InstalledExtension } from './types'

export const categoryOrder: readonly CatalogCategory[] = [
  'lookup',
  'theme',
  'export',
  'navigation',
  'utility',
]

export interface CatalogFilter {
  query: string
  category: CatalogCategory | 'all'
  showIncompatible: boolean
}

export interface CatalogConsentView {
  entry: CatalogEntry
  updateFrom: string | null
  permissions: string[]
  optionalPermissions: string[]
  downloadHost: string | null
}

export function catalogDownloadHost(downloadUrl: string): string | null {
  try {
    return new URL(downloadUrl).host || null
  } catch {
    return null
  }
}

/** Build the pre-download install/update consent model from a verified catalog entry (G1, P5). */
export function buildCatalogConsent(
  item: CatalogEntryView,
  installed: readonly InstalledExtension[],
): CatalogConsentView {
  const { entry, state } = item
  if (state.kind === 'updateAvailable') {
    const existing = installed.find((x) => x.manifest.id === entry.id)
    const granted = new Set(existing?.granted ?? [])
    return {
      entry,
      updateFrom: state.installedVersion,
      permissions: entry.permissions.filter((p) => !granted.has(p)),
      optionalPermissions: entry.optionalPermissions.filter((p) => !granted.has(p)),
      downloadHost: catalogDownloadHost(entry.downloadUrl),
    }
  }
  return {
    entry,
    updateFrom: null,
    permissions: [...entry.permissions],
    optionalPermissions: [...entry.optionalPermissions],
    downloadHost: catalogDownloadHost(entry.downloadUrl),
  }
}

export function filterCatalog(
  entries: readonly CatalogEntryView[],
  filter: CatalogFilter,
): CatalogEntryView[] {
  const q = filter.query.trim().toLowerCase()
  return entries.filter((item) => {
    if (!filter.showIncompatible && item.state.kind === 'incompatible') return false
    if (filter.category !== 'all' && item.entry.category !== filter.category) return false
    if (!q) return true
    const e = item.entry
    return (
      e.name.toLowerCase().includes(q) ||
      e.summary.toLowerCase().includes(q) ||
      e.publisher.toLowerCase().includes(q) ||
      e.category.toLowerCase().includes(q) ||
      e.id.toLowerCase().includes(q) ||
      e.contributesSummary.some((c) => c.toLowerCase().includes(q))
    )
  })
}
