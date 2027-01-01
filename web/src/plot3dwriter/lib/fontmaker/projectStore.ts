// IndexedDB store for Font Maker projects (stores: 'fontmakerProjects').
// Reuses the shared plotter DB opener from lib/indexedDb.ts so the object
// store creation happens in the single upgrade path.
import { createId } from '../id'
import { openDatabase } from '../indexedDb'
import { DEFAULT_TEMPLATE_CONFIG } from './geometry'
import type { FontMakerProject } from './types'

const FM_STORE = 'fontmakerProjects'

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function listFontMakerProjects(): Promise<FontMakerProject[]> {
  const database = await openDatabase()
  const transaction = database.transaction(FM_STORE, 'readonly')
  const result = await requestToPromise(transaction.objectStore(FM_STORE).getAll())

  database.close()

  return result as FontMakerProject[]
}

export async function loadFontMakerProject(id: string): Promise<FontMakerProject | null> {
  const database = await openDatabase()
  const transaction = database.transaction(FM_STORE, 'readonly')
  const result = await requestToPromise(transaction.objectStore(FM_STORE).get(id))

  database.close()

  return (result as FontMakerProject | undefined) ?? null
}

/** Persists the project; bumps updatedAt so save stamps are visible to callers. */
export async function saveFontMakerProject(project: FontMakerProject): Promise<void> {
  const stamped: FontMakerProject = { ...project, updatedAt: Date.now() }
  const database = await openDatabase()
  const transaction = database.transaction(FM_STORE, 'readwrite')

  await requestToPromise(transaction.objectStore(FM_STORE).put(stamped))
  database.close()
}

export async function deleteFontMakerProject(id: string): Promise<void> {
  const database = await openDatabase()
  const transaction = database.transaction(FM_STORE, 'readwrite')

  await requestToPromise(transaction.objectStore(FM_STORE).delete(id))
  database.close()
}

/** Creates a fresh project with owner-agreed metric defaults (S1 screen). */
export async function createFontMakerProject(name: string): Promise<FontMakerProject> {
  const now = Date.now()
  const project: FontMakerProject = {
    id: createId('fm-project'),
    name,
    createdAt: now,
    updatedAt: now,
    kitIds: [],
    extraChars: [],
    // Deep clone: the nested guides/hint objects of DEFAULT_TEMPLATE_CONFIG
    // must not alias the shared default until the first nested replacement.
    templateConfig: structuredClone(DEFAULT_TEMPLATE_CONFIG),
    glyphPages: 0,
    glyphs: [],
    // W2-LIGA: ligature defs stored on the project shape; saved projects from
    // before the field carry `undefined` and every consumer treats that as [].
    ligatures: [],
  }

  const database = await openDatabase()
  const transaction = database.transaction(FM_STORE, 'readwrite')

  await requestToPromise(transaction.objectStore(FM_STORE).put(project))
  database.close()

  return project
}
