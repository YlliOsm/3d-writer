import type { StoredFontRecord } from '../types'

const DB_NAME = '3dwriter-studio'
// Font Maker adds its own object store (created in the upgrade below), so the
// version is bumped exactly +1 from 1 to 2.
const DB_VERSION = 2
const STORE_NAME = 'fonts'

/** Shared opener for the plotter stores; Font Maker's projectStore reuses it. */
export function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)

    request.onupgradeneeded = () => {
      const database = request.result

      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'id' })
      }

      if (!database.objectStoreNames.contains('fontmakerProjects')) {
        database.createObjectStore('fontmakerProjects', { keyPath: 'id' })
      }
    }

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function getStoredFonts(): Promise<StoredFontRecord[]> {
  const database = await openDatabase()
  const transaction = database.transaction(STORE_NAME, 'readonly')
  const result = await requestToPromise(transaction.objectStore(STORE_NAME).getAll())

  database.close()

  return result as StoredFontRecord[]
}

export async function saveStoredFont(font: StoredFontRecord): Promise<void> {
  const database = await openDatabase()
  const transaction = database.transaction(STORE_NAME, 'readwrite')

  await requestToPromise(transaction.objectStore(STORE_NAME).put(font))
  database.close()
}

export async function deleteStoredFont(id: string): Promise<void> {
  const database = await openDatabase()
  const transaction = database.transaction(STORE_NAME, 'readwrite')

  await requestToPromise(transaction.objectStore(STORE_NAME).delete(id))
  database.close()
}

export async function clearStoredFonts(): Promise<void> {
  const database = await openDatabase()
  const transaction = database.transaction(STORE_NAME, 'readwrite')

  await requestToPromise(transaction.objectStore(STORE_NAME).clear())
  database.close()
}
