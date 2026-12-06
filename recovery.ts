import type { Project, Stroke } from './sketch.js';

export type Snapshot = { project: Project; dirty: boolean; name: string };
export type RecoveryCheckpoint = { strokeCount: number; revision: number };
type RecoveryHeader = Omit<Snapshot, 'project'> & {
  project: Omit<Project, 'strokes'>;
} & RecoveryCheckpoint;

export function openRecovery(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('sketch', 2);
    let blocked = false;
    // Let drawing start if an older browser tab is holding the database open.
    request.onblocked = () => {
      blocked = true;
      reject(new Error('The recovery database is open in another window.'));
    };
    request.onupgradeneeded = event => {
      if (event.oldVersion === 0) request.result.createObjectStore('projects');
      request.result.createObjectStore('strokes');
    };
    request.onsuccess = () => {
      const database = request.result;
      if (blocked) {
        database.close();
        return;
      }
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => reject(request.error);
  });
}

export function readRecovery(db: IDBDatabase): Promise<{
  snapshot: Partial<Snapshot>;
  checkpoint?: RecoveryCheckpoint;
} | undefined> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['projects', 'strokes']);
    transaction.onabort = () => reject(transaction.error);
    const request = transaction.objectStore('projects').get('current');
    request.onsuccess = () => {
      const saved = request.result as RecoveryHeader | Snapshot | undefined;
      if (!saved || typeof saved !== 'object') {
        resolve(undefined);
        return;
      }
      if (!('strokeCount' in saved)) {
        resolve({ snapshot: saved });
        return;
      }
      const strokes = transaction.objectStore('strokes').getAll();
      strokes.onsuccess = () => {
        const savedStrokes = strokes.result as Stroke[];
        if (savedStrokes.length !== saved.strokeCount) {
          reject(new Error('The recovery sketch is incomplete.'));
          return;
        }
        resolve({
          snapshot: {
            project: { ...saved.project, strokes: savedStrokes }, dirty: saved.dirty, name: saved.name
          },
          checkpoint: { strokeCount: saved.strokeCount, revision: saved.revision }
        });
      };
    };
  });
}

export function writeRecovery(
  db: IDBDatabase, { project, dirty, name }: Snapshot, checkpoint?: RecoveryCheckpoint
): Promise<RecoveryCheckpoint> {
  const strokeCount = project.strokes.length;
  const view = { ...project.view };
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['projects', 'strokes'], 'readwrite');
    transaction.onabort = () => reject(transaction.error);
    const projects = transaction.objectStore('projects');
    const request = projects.get('current');
    request.onsuccess = () => {
      try {
        const previous = request.result as RecoveryHeader | undefined;
        const revision = (previous?.revision ?? 0) + 1;
        const next = { strokeCount, revision };
        // A tab may have replaced recovery since this window last wrote to it.
        const from = checkpoint && previous?.revision === checkpoint.revision ? checkpoint.strokeCount : 0;
        const strokes = transaction.objectStore('strokes');
        if (from === 0) strokes.clear();
        for (let index = from; index < strokeCount; index++) {
          strokes.put(project.strokes[index], index);
        }
        const header: RecoveryHeader = { project: { version: project.version, view }, dirty, name, ...next };
        projects.put(header, 'current');
        transaction.oncomplete = () => resolve(next);
      } catch (error) {
        transaction.abort();
        reject(error);
      }
    };
  });
}
