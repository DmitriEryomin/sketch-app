import { blankProject, grades, minZoom, maxZoom, validateProject } from './sketch.js';
import type { Grade, Ink, Point, Project, Stroke, Tool, View } from './sketch.js';
import { openRecovery, readRecovery, writeRecovery } from './recovery.js';
import type { RecoveryCheckpoint } from './recovery.js';
import { SketchRenderer } from './rendering.js';

declare global {
  interface Window {
    __TAURI__?: {
      core: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> };
      event: { listen(event: string, handler: (event: { payload: unknown }) => void): Promise<() => void> };
    };
  }
}

type Position = [number, number];
type NativePressureSample = {
  phase: 'down' | 'move';
  time: number;
  pressure: number;
  eraser: boolean;
};
type PendingPressure = {
  point: Point;
  phase: NativePressureSample['phase'];
  time: number;
  bestDistance: number;
};
type Gesture =
  | { id: number; stroke: Stroke; startedAt: number; pressurePoints: PendingPressure[] }
  | { id: number; stroke?: undefined; start: Position; view: View };

function isNativePressureSample(payload: unknown): payload is NativePressureSample {
  if (typeof payload !== 'object' || payload === null) return false;
  const { phase, time, pressure, eraser } = payload as Record<string, unknown>;
  return (phase === 'down' || phase === 'move') && typeof time === 'number' && Number.isFinite(time) &&
    typeof pressure === 'number' && pressure >= 0 && pressure <= 1 && typeof eraser === 'boolean';
}

type ProjectFile = { name: string; contents: string };

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error('Missing element: ' + id);
  return element as T;
}

const desktop = window.__TAURI__?.core;
const canvas = byId<HTMLCanvasElement>('canvas');
const zoom = byId('zoom');
const updateDialog = byId<HTMLDialogElement>('update-dialog');
const settings: Record<Tool, { thickness: number; opacity?: number }> = {
  brush: { thickness: 18, opacity: 70 },
  pen: { thickness: 4, opacity: 100 },
  pencil: { thickness: 5, opacity: 85 },
  eraser: { thickness: 24 }
};

let project = blankProject();
const renderer = new SketchRenderer(canvas, project);
let tool: Tool = 'pencil';
let color: Ink = 'black';
let name = 'Untitled';
let dirty = false;
let notice = '';
let recoveryFailed = false;
let db: IDBDatabase | undefined;
let savedRecovery: { strokes: Stroke[]; checkpoint: RecoveryCheckpoint } | undefined;
let recoveryPending = false;
let recoveryWrite: Promise<void> | undefined;
let ready = false;
let spaceHeld = false;
let gesture: Gesture | undefined;
let frame: number | undefined;
let viewTimer: ReturnType<typeof setTimeout> | undefined;
let navigationTimer: ReturnType<typeof setTimeout> | undefined;
let projectIO = false;
let checkingForUpdates = false;
let availableUpdate: string | null = null;
let useNativePressure = false;
const nativePressure: NativePressureSample[] = [];
let pendingEnd: { id: number; position: Position } | undefined;

function updateStatus() {
  const status = byId('status');
  const message = [
    name + (dirty ? ' · Unsaved changes' : ''),
    notice,
    recoveryFailed ? 'Browser recovery unavailable. Use Save As to keep your work.' : ''
  ].filter(Boolean).join(' · ');
  if (status.textContent !== message) status.textContent = message;
}

function persist() {
  clearTimeout(viewTimer);
  viewTimer = undefined;
  const database = db;
  if (!database) return;
  recoveryPending = true;
  recoveryWrite ??= Promise.resolve().then(() => flushRecovery(database));
  return recoveryWrite;
}

async function flushRecovery(database: IDBDatabase) {
  while (recoveryPending) {
    recoveryPending = false;
    const strokes = project.strokes;
    const previous = savedRecovery?.strokes === strokes ? savedRecovery.checkpoint : undefined;
    try {
      // Only advance the checkpoint after the entire transaction commits.
      const checkpoint = await writeRecovery(database, { project, dirty, name }, previous);
      savedRecovery = { strokes, checkpoint };
      if (recoveryFailed) {
        recoveryFailed = false;
        updateStatus();
      }
    } catch {
      recoveryFailed = true;
      updateStatus();
    }
  }
  recoveryWrite = undefined;
}

function updateControls() {
  document.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
  });
  document.querySelectorAll<HTMLButtonElement>('[data-color]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.color === color));
  });
  const { thickness, opacity } = settings[tool];
  byId<HTMLInputElement>('thickness').value = String(thickness);
  byId<HTMLOutputElement>('thickness-value').value = thickness + ' px';
  byId<HTMLInputElement>('opacity').value = String(opacity ?? 100);
  byId<HTMLOutputElement>('opacity-value').value = (opacity ?? 100) + '%';
  byId('opacity-control').hidden = tool === 'eraser';
  byId('grade-control').hidden = tool !== 'pencil';
}

function requestDraw() {
  if (frame === undefined) frame = requestAnimationFrame(render);
}

function requestNavigationDraw() {
  clearTimeout(navigationTimer);
  navigationTimer = setTimeout(finishNavigation, 100);
  requestDraw();
}

function finishNavigation() {
  clearTimeout(navigationTimer);
  navigationTimer = undefined;
  requestDraw();
}

function render() {
  applyNativePressure();
  commitPendingEnd();
  frame = undefined;
  if (renderer.render(gesture?.stroke, navigationTimer !== undefined)) requestDraw();
  const percent = Math.round(project.view.scale * 100) + '%';
  if (zoom.textContent !== percent) zoom.textContent = percent;
}

function resize() {
  if (renderer.resize()) requestDraw();
}

function localPoint(event: Pick<PointerEvent, 'clientX' | 'clientY'>, bounds = canvas.getBoundingClientRect()): Position {
  return [event.clientX - bounds.left, event.clientY - bounds.top];
}

function sample(stroke: Stroke, [x, y]: Position, pressure: number) {
  const view = project.view;
  const point: Point = [(x - view.x) / view.scale, (y - view.y) / view.scale, pressure];
  const last = stroke.points.at(-1);
  if (last && point.every((value, index) => value === last[index])) return;
  stroke.points.push(point);
  return point;
}

function updateCursor() {
  canvas.classList.toggle('pan-ready', spaceHeld);
  canvas.classList.toggle('panning', Boolean(gesture && !gesture.stroke));
}

function startGesture(id: number, position: Position, pressure: number, eraser: boolean, startedAt: number): boolean {
  if (!ready || projectIO || gesture) return false;
  if (spaceHeld) {
    gesture = { id, start: position, view: { ...project.view } };
  } else {
    if (navigationTimer !== undefined) finishNavigation();
    const activeTool = eraser ? 'eraser' : tool;
    const stroke: Stroke = {
      tool: activeTool,
      color,
      grade: byId<HTMLSelectElement>('grade').value as Grade,
      thickness: settings[activeTool].thickness,
      opacity: (settings[activeTool].opacity ?? 100) / 100,
      points: []
    };
    gesture = { id, stroke, startedAt, pressurePoints: [] };
    sample(stroke, position, pressure);
  }
  updateCursor();
  requestDraw();
  return true;
}

function moveGesture(id: number, position: Position, pressure: number, event: PointerEvent) {
  if (gesture?.id !== id) return;
  if (gesture.stroke) {
    trackPressure(event, sample(gesture.stroke, position, pressure), 'move');
    requestDraw();
  } else {
    project.view.x = gesture.view.x + position[0] - gesture.start[0];
    project.view.y = gesture.view.y + position[1] - gesture.start[1];
    requestNavigationDraw();
  }
}

function finishGesture(id: number, commit: boolean, position?: Position) {
  if (gesture?.id !== id) return;
  const { stroke } = gesture;
  pendingEnd = undefined;
  if (stroke && commit && position) {
    const last = stroke.points[stroke.points.length - 1];
    sample(stroke, position, last[2]);
  }
  gesture = undefined;
  if (stroke && commit) {
    project.strokes.push(stroke);
    dirty = true;
    notice = '';
    updateStatus();
  }
  if (!stroke) finishNavigation();
  if (!stroke || commit) persist();
  updateCursor();
  requestDraw();
  showAvailableUpdate();
}

function browserPressure(event: PointerEvent): number {
  return event.pointerType === 'pen' ? event.pressure : 0.5;
}

function eventTime(event: PointerEvent): number {
  return performance.timeOrigin + event.timeStamp;
}

function trackPressure(event: PointerEvent, point: Point | undefined, phase: NativePressureSample['phase']) {
  if (!gesture?.stroke || !point || !useNativePressure ||
      (event.pointerType !== 'mouse' && event.pointerType !== 'pen')) return;
  gesture.pressurePoints.push({
    point,
    phase,
    time: eventTime(event),
    bestDistance: phase === 'down' ? 8 : 24
  });
}

function applyNativePressure() {
  if (!gesture?.stroke || !gesture.pressurePoints.length) return;
  const { stroke, startedAt, pressurePoints } = gesture;
  // AppKit and the DOM arrive on separate queues. Only update pressure on
  // nearby browser samples and always leave their recorded positions alone.
  for (const point of pressurePoints) {
    for (const native of nativePressure) {
      if (native.phase !== point.phase || native.time < startedAt - 8) continue;
      const distance = Math.abs(native.time - point.time);
      if (distance >= point.bestDistance) continue;
      point.point[2] = native.pressure;
      point.bestDistance = distance;
      if (native.eraser && stroke.tool !== 'eraser') {
        stroke.tool = 'eraser';
        stroke.thickness = settings.eraser.thickness;
        stroke.opacity = 1;
      }
    }
  }
  const cutoff = performance.timeOrigin + performance.now() - 80;
  gesture.pressurePoints = pressurePoints.filter(point => point.time >= cutoff);
}

function commitPendingEnd() {
  if (pendingEnd) finishGesture(pendingEnd.id, true, pendingEnd.position);
}

canvas.addEventListener('pointerdown', event => {
  if (pendingEnd) {
    applyNativePressure();
    commitPendingEnd();
  }
  const eraser = event.pointerType === 'pen' && (event.button === 5 || Boolean(event.buttons & 32));
  if (event.button !== 0 && !eraser) return;
  if (startGesture(event.pointerId, localPoint(event), browserPressure(event), eraser, eventTime(event))) {
    trackPressure(event, gesture?.stroke?.points[0], 'down');
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
  }
});

canvas.addEventListener('pointermove', event => {
  if (gesture?.id !== event.pointerId || pendingEnd) return;
  const bounds = canvas.getBoundingClientRect();
  const samples = gesture.stroke ? event.getCoalescedEvents?.() : undefined;
  for (const item of samples?.length ? samples : [event]) {
    moveGesture(event.pointerId, localPoint(item, bounds), browserPressure(item), item);
  }
});

canvas.addEventListener('pointerup', event => {
  if (gesture?.id !== event.pointerId) return;
  const position = localPoint(event);
  if (gesture.stroke && useNativePressure) {
    pendingEnd = { id: event.pointerId, position };
    requestDraw();
  } else {
    finishGesture(event.pointerId, true, position);
  }
});
canvas.addEventListener('pointercancel', event => finishGesture(event.pointerId, false));
canvas.addEventListener('lostpointercapture', event => {
  if (pendingEnd?.id !== event.pointerId) finishGesture(event.pointerId, false);
});

function handleNativePressure(payload: unknown) {
  if (!isNativePressureSample(payload)) return;
  nativePressure.push(payload);
  if (nativePressure.length > 128) nativePressure.shift();
  if (gesture?.stroke) requestDraw();
}

window.addEventListener('keydown', event => {
  if (event.code !== 'Space' || (event.target as Element | null)?.closest?.('button, input, select, textarea, [contenteditable]')) return;
  event.preventDefault();
  spaceHeld = true;
  updateCursor();
});
window.addEventListener('keyup', event => {
  if (event.code !== 'Space') return;
  spaceHeld = false;
  updateCursor();
});
window.addEventListener('blur', () => {
  spaceHeld = false;
  if (pendingEnd) {
    applyNativePressure();
    commitPendingEnd();
  } else if (gesture) {
    finishGesture(gesture.id, false);
  }
  nativePressure.length = 0;
  updateCursor();
});

canvas.addEventListener('wheel', event => {
  event.preventDefault();
  if (!ready || projectIO || gesture) return;
  const view = project.view;
  const [x, y] = localPoint(event);
  const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
  const scale = Math.max(minZoom, Math.min(maxZoom, view.scale * Math.exp(-event.deltaY * multiplier * 0.0015)));
  if (scale === view.scale) return;
  const ratio = scale / view.scale;
  project.view = { x: x - (x - view.x) * ratio, y: y - (y - view.y) * ratio, scale };
  requestNavigationDraw();
  clearTimeout(viewTimer);
  viewTimer = setTimeout(persist, 150);
}, { passive: false });

zoom.addEventListener('click', () => {
  if (!ready || projectIO || gesture) return;
  project.view = blankProject().view;
  finishNavigation();
  persist();
});

for (const grade of grades) byId<HTMLSelectElement>('grade').add(new Option(grade));
byId<HTMLSelectElement>('grade').value = 'HB';
byId('tools').addEventListener('click', event => {
  const button = (event.target as Element | null)?.closest<HTMLElement>('[data-tool]');
  if (!button) return;
  tool = button.dataset.tool as Tool;
  updateControls();
});
byId('colors').addEventListener('click', event => {
  const button = (event.target as Element | null)?.closest<HTMLElement>('[data-color]');
  if (!button) return;
  color = button.dataset.color as Ink;
  updateControls();
});
for (const setting of ['thickness', 'opacity'] as const) {
  byId(setting).addEventListener('input', event => {
    settings[tool][setting] = (event.currentTarget as HTMLInputElement).valueAsNumber;
    updateControls();
  });
}

function canReplace() {
  return !dirty || window.confirm('Replace this sketch? Changes since your last Save As will be lost.');
}

function replaceProject(next: Project, nextName: string) {
  if (gesture) finishGesture(gesture.id, false);
  project = next;
  renderer.loadProject(project);
  name = nextName;
  dirty = false;
  notice = '';
  finishNavigation();
  updateStatus();
  persist();
}

function projectName(filename: string): string {
  return filename.replace(/(?:\.sketch)?\.json$|\.sk$/i, '') || 'Untitled';
}

function openProject(file: ProjectFile): void {
  const next = validateProject(JSON.parse(file.contents));
  if (canReplace()) replaceProject(next, projectName(file.name));
}

function reportFileError(action: 'open' | 'save', error: unknown): void {
  const details = error instanceof SyntaxError ? 'The file is not valid JSON.' :
    error instanceof Error ? error.message : String(error);
  notice = 'Could not ' + action + ' project. ' + details;
  updateStatus();
}

function newProject() {
  if (ready && !projectIO && !gesture && canReplace()) replaceProject(blankProject(), 'Untitled');
}

const fileInput = byId<HTMLInputElement>('file');
async function chooseProject() {
  if (!ready || projectIO || gesture) return;
  if (!desktop) {
    fileInput.click();
    return;
  }
  projectIO = true;
  try {
    const file = await desktop.invoke<ProjectFile | null>('open_project');
    if (file) openProject(file);
  } catch (error) {
    reportFileError('open', error);
  } finally {
    finishProjectIO();
  }
}

fileInput.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (!file || projectIO || gesture) return;
  projectIO = true;
  try {
    openProject({ name: file.name, contents: await file.text() });
  } catch (error) {
    reportFileError('open', error);
  } finally {
    finishProjectIO();
  }
});

async function saveProject() {
  if (!ready || projectIO || gesture) return;
  projectIO = true;
  try {
    await writeProjectFile();
  } finally {
    finishProjectIO();
  }
}

async function writeProjectFile(): Promise<boolean> {
  try {
    const contents = JSON.stringify(project);
    if (desktop) {
      const filename = await desktop.invoke<string | null>('save_project', { name, contents });
      if (!filename) return false;
      name = projectName(filename);
      notice = 'Saved.';
    } else {
      const blob = new Blob([contents], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const download = document.createElement('a');
      download.href = url;
      download.download = name + '.sk';
      download.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      notice = 'Download requested.';
    }
    dirty = false;
    updateStatus();
    persist();
    return true;
  } catch (error) {
    reportFileError('save', error);
    return false;
  }
}

function finishProjectIO() {
  projectIO = false;
  showAvailableUpdate();
}

function showAvailableUpdate() {
  if (!availableUpdate || !ready || projectIO || gesture) return;
  projectIO = true;
  byId('update-description').textContent = dirty
    ? 'Sketch ' + availableUpdate + ' is ready. Save your drawing before Sketch restarts.'
    : 'Sketch ' + availableUpdate + ' is ready. Install it and restart Sketch?';
  updateDialog.returnValue = 'later';
  updateDialog.showModal();
}

async function checkForUpdates(manual: boolean) {
  if (!desktop || checkingForUpdates || availableUpdate || projectIO) return;
  checkingForUpdates = true;
  if (manual) {
    notice = 'Checking for updates…';
    updateStatus();
  }
  try {
    availableUpdate = await desktop.invoke<string | null>('check_update');
    if (availableUpdate) {
      if (manual && notice === 'Checking for updates…') {
        notice = '';
        updateStatus();
      }
      showAvailableUpdate();
    } else if (manual) {
      notice = 'Sketch is up to date.';
      updateStatus();
    }
  } catch (error) {
    if (manual) {
      notice = 'Could not check for updates. ' + String(error);
      updateStatus();
    }
  } finally {
    checkingForUpdates = false;
  }
}

async function installUpdate(version: string) {
  if (!desktop) {
    finishProjectIO();
    return;
  }
  try {
    if (dirty && !(await writeProjectFile())) {
      finishProjectIO();
      return;
    }
    await persist();
    notice = 'Installing Sketch ' + version + '…';
    updateStatus();
    await desktop.invoke('install_update', { version });
  } catch (error) {
    notice = 'Could not install the update. ' + String(error);
    updateStatus();
    finishProjectIO();
  }
}

updateDialog.addEventListener('close', () => {
  const version = availableUpdate;
  availableUpdate = null;
  if (version && updateDialog.returnValue === 'install') {
    void installUpdate(version);
  } else {
    finishProjectIO();
  }
});

const projectActions = { new: newProject, open: chooseProject, save: saveProject };
const projectButtons = byId('project-buttons');
for (const [id, action] of Object.entries(projectActions)) {
  byId(id).addEventListener('click', action);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && viewTimer !== undefined && ready) persist();
});
new ResizeObserver(resize).observe(canvas);
window.addEventListener('resize', resize);
updateControls();
updateStatus();

async function initialize() {
  if (window.__TAURI__) {
    try {
      await window.__TAURI__.event.listen('project-menu', ({ payload }) => {
        if (payload === 'new' || payload === 'open' || payload === 'save') {
          void projectActions[payload]();
        } else if (payload === 'check-for-updates') {
          void checkForUpdates(true);
        }
      });
      projectButtons.hidden = true;
    } catch (error) {
      console.error('Could not connect the File menu', error);
    }
  }
  if (desktop && window.__TAURI__) {
    try {
      if (await desktop.invoke<boolean>('native_pointer_available')) {
        await window.__TAURI__.event.listen('canvas-pressure', ({ payload }) => {
          handleNativePressure(payload);
        });
        useNativePressure = true;
      }
    } catch (error) {
      console.error('Could not connect native tablet pressure', error);
    }
  }
  try {
    db = await openRecovery();
    const saved = await readRecovery(db);
    if (saved) {
      project = validateProject(saved.snapshot.project);
      dirty = saved.snapshot.dirty === true;
      if (typeof saved.snapshot.name === 'string' && saved.snapshot.name) name = saved.snapshot.name;
      notice = 'Recovered last sketch.';
      renderer.loadProject(project);
      const checkpoint = saved.checkpoint ?? await writeRecovery(db, { project, dirty, name });
      savedRecovery = { strokes: project.strokes, checkpoint };
    }
  } catch {
    recoveryFailed = true;
  } finally {
    ready = true;
    for (const id of ['new', 'open', 'save']) byId<HTMLButtonElement>(id).disabled = false;
    updateStatus();
    requestDraw();
    void checkForUpdates(false);
  }
}

initialize();
