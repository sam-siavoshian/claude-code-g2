import type { AppSnapshot, SidebarItem } from './shared'

// The list of voice sessions.
export function buildSidebarItems(snapshot: AppSnapshot): SidebarItem[] {
  const items: SidebarItem[] = snapshot.sessions.map((s) => ({
    kind: 'session',
    id: s.id,
    label: s.title,
    isActive: s.id === snapshot.activeSessionId,
    busy: s.busy,
  }))
  items.push({ kind: 'new', label: '+ new' })
  items.push({ kind: 'home', label: 'back to computers' })
  return items
}
