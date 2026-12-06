import { blankProject, drawStroke, grades, minZoom, maxZoom, validateProject } from './sketch.js';
import type { Grade, Ink, Point, Project, Stroke, Tool, View } from './sketch.js';
import { openRecovery, readRecovery, writeRecovery } from './recovery.js';

declare global {
  interface Window {
    __TAURI__?: { core: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> } };
  }
}

type Gesture =
  | { id: number; stroke: Stroke }
  | { id: number; stroke?: undefined; start: [number, number]; view: View };
type ProjectFile = { name: string; contents: string };

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error('Missing element: ' + id);
  return element as T;
}

function drawingContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas 2D is unavailable.');
  return context;
}

const desktop = window.__TAURI__?.core;
const canvas = byId<HTMLCanvasElement>('canvas');
const ctx = drawingContext(canvas);
const committed = document.createElement('canvas');
const committedCtx = drawingContext(committed);
const settings: Record<Tool, { thickness: number; opacity?: number }> = {
  brush: { thickness: 18, opacity: 70 },
  pen: { thickness: 4, opacity: 100 },
  pencil: { thickness: 5, opacity: 85 },
  eraser: { thickness: 24 }
};

let project = blankProject();
let tool: Tool = 'pencil';
let color: Ink = 'black';
let name = 'Untitled';
let dirty = false;
let notice = '';
let recoveryFailed = false;
let db: IDBDatabase | undefined;
let ready = false;
let spaceHeld = false;
let gesture: Gesture | undefined;
let frame: number | undefined;
let cacheInvalid = true;
let viewTimer: ReturnType<typeof setTimeout> | undefined;
let projectIO = false;
let pixelRatio = 1;

function updateStatus() {
  byId('status').textContent = [
    name + (dirty ? ' · Unsaved changes' : ''),
    notice,
    recoveryFailed ? 'Browser recovery unavailable. Use Save As to keep your work.' : ''
  ].filter(Boolean).join(' · ');
}

function persist() {
  clearTimeout(viewTimer);
  viewTimer = undefined;
  if (!db) return;
  // IndexedDB snapshots values when put is called and orders writes to this store.
  writeRecovery(db, { project, dirty, name }).then(() => {
    if (recoveryFailed) {
      recoveryFailed = false;
      updateStatus();
    }
  }).catch(() => {
    recoveryFailed = true;
    updateStatus();
  });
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

function requestDraw(invalidate = false) {
  cacheInvalid ||= invalidate;
  if (frame === undefined) frame = requestAnimationFrame(render);
}

function setViewTransform(context: CanvasRenderingContext2D) {
  const { x, y, scale } = project.view;
  context.setTransform(pixelRatio * scale, 0, 0, pixelRatio * scale, x * pixelRatio, y * pixelRatio);
}

function render() {
  frame = undefined;
  if (cacheInvalid) {
    committedCtx.resetTransform();
    committedCtx.clearRect(0, 0, committed.width, committed.height);
    setViewTransform(committedCtx);
    for (const stroke of project.strokes) drawStroke(committedCtx, stroke);
    cacheInvalid = false;
  }
  ctx.resetTransform();
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(committed, 0, 0);
  if (gesture?.stroke) {
    setViewTransform(ctx);
    drawStroke(ctx, gesture.stroke);
  }
  byId('zoom').textContent = Math.round(project.view.scale * 100) + '%';
}

function resize() {
  pixelRatio = window.devicePixelRatio || 1;
  const { width, height } = canvas.getBoundingClientRect();
  canvas.width = committed.width = Math.max(1, Math.round(width * pixelRatio));
  canvas.height = committed.height = Math.max(1, Math.round(height * pixelRatio));
  requestDraw(true);
}

function localPoint(event: PointerEvent | WheelEvent, bounds = canvas.getBoundingClientRect()): [number, number] {
  return [event.clientX - bounds.left, event.clientY - bounds.top];
}

function sample(stroke: Stroke, event: PointerEvent, bounds?: DOMRect) {
  const [x, y] = localPoint(event, bounds);
  const view = project.view;
  const pressure = event.pointerType === 'pen' ? event.pressure : 0.5;
  const points = stroke.points;
  const point: Point = [(x - view.x) / view.scale, (y - view.y) / view.scale, pressure];
  const last = points.at(-1);
  if (!last || !point.every((value, index) => value === last[index])) points.push(point);
}

function updateCursor() {
  canvas.classList.toggle('pan-ready', spaceHeld);
  canvas.classList.toggle('panning', Boolean(gesture && !gesture.stroke));
}

canvas.addEventListener('pointerdown', event => {
  const physicalEraser = event.pointerType === 'pen' && (event.button === 5 || Boolean(event.buttons & 32));
  if (!ready || projectIO || gesture || (event.button !== 0 && !physicalEraser)) return;
  event.preventDefault();
  canvas.setPointerCapture(event.pointerId);
  if (spaceHeld) {
    gesture = { id: event.pointerId, start: localPoint(event), view: { ...project.view } };
  } else {
    const activeTool = physicalEraser ? 'eraser' : tool;
    const stroke: Stroke = {
      tool: activeTool,
      color,
      grade: byId<HTMLSelectElement>('grade').value as Grade,
      thickness: settings[activeTool].thickness,
      opacity: (settings[activeTool].opacity ?? 100) / 100,
      points: []
    };
    gesture = { id: event.pointerId, stroke };
    sample(stroke, event);
  }
  updateCursor();
  requestDraw();
});

canvas.addEventListener('pointermove', event => {
  if (gesture?.id !== event.pointerId) return;
  if (gesture.stroke) {
    const bounds = canvas.getBoundingClientRect();
    const samples = event.getCoalescedEvents?.();
    for (const item of samples?.length ? samples : [event]) sample(gesture.stroke, item, bounds);
    requestDraw();
  } else {
    const [x, y] = localPoint(event);
    project.view.x = gesture.view.x + x - gesture.start[0];
    project.view.y = gesture.view.y + y - gesture.start[1];
    requestDraw(true);
  }
});

function finishGesture(event: Pick<PointerEvent, 'pointerId'>, commit: boolean) {
  if (gesture?.id !== event.pointerId) return;
  const { stroke } = gesture;
  if (stroke && commit && event instanceof PointerEvent) {
    const last = stroke.points[stroke.points.length - 1];
    const [x, y] = localPoint(event);
    const view = project.view;
    const end: Point = [(x - view.x) / view.scale, (y - view.y) / view.scale, last[2]];
    if (end[0] !== last[0] || end[1] !== last[1]) stroke.points.push(end);
  }
  gesture = undefined;
  if (stroke && commit) {
    project.strokes.push(stroke);
    if (!cacheInvalid) drawStroke(committedCtx, stroke);
    dirty = true;
    notice = '';
    updateStatus();
  }
  if (!stroke || commit) persist();
  updateCursor();
  requestDraw();
}

canvas.addEventListener('pointerup', event => finishGesture(event, true));
canvas.addEventListener('pointercancel', event => finishGesture(event, false));
canvas.addEventListener('lostpointercapture', event => finishGesture(event, false));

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
  updateCursor();
});

canvas.addEventListener('wheel', event => {
  event.preventDefault();
  if (!ready || projectIO || gesture) return;
  const view = project.view;
  const [x, y] = localPoint(event);
  const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1;
  const scale = Math.max(minZoom, Math.min(maxZoom, view.scale * Math.exp(-event.deltaY * multiplier * 0.0015)));
  const ratio = scale / view.scale;
  project.view = { x: x - (x - view.x) * ratio, y: y - (y - view.y) * ratio, scale };
  requestDraw(true);
  clearTimeout(viewTimer);
  viewTimer = setTimeout(persist, 150);
}, { passive: false });

byId('zoom').addEventListener('click', () => {
  if (!ready || projectIO || gesture) return;
  project.view = blankProject().view;
  requestDraw(true);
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
  if (gesture) finishGesture({ pointerId: gesture.id }, false);
  project = next;
  name = nextName;
  dirty = false;
  notice = '';
  requestDraw(true);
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

byId('new').addEventListener('click', () => {
  if (!projectIO && !gesture && canReplace()) replaceProject(blankProject(), 'Untitled');
});
const fileInput = byId<HTMLInputElement>('file');
byId('open').addEventListener('click', async () => {
  if (projectIO || gesture) return;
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
    projectIO = false;
  }
});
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
    projectIO = false;
  }
});

byId('save').addEventListener('click', async () => {
  if (projectIO || gesture) return;
  projectIO = true;
  try {
    const contents = JSON.stringify(project);
    if (desktop) {
      const filename = await desktop.invoke<string | null>('save_project', { name, contents });
      if (!filename) return;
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
  } catch (error) {
    reportFileError('save', error);
  } finally {
    projectIO = false;
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden && viewTimer !== undefined && ready) persist();
});
new ResizeObserver(resize).observe(canvas);
window.addEventListener('resize', resize);
updateControls();
updateStatus();

async function initialize() {
  try {
    db = await openRecovery();
    const saved = await readRecovery(db);
    if (saved) {
      project = validateProject(saved.project);
      dirty = saved.dirty === true;
      if (typeof saved.name === 'string' && saved.name) name = saved.name;
      notice = 'Recovered last sketch.';
    }
  } catch {
    recoveryFailed = true;
  } finally {
    ready = true;
    for (const id of ['new', 'open', 'save']) byId<HTMLButtonElement>(id).disabled = false;
    updateStatus();
    requestDraw(true);
  }
}

initialize();
