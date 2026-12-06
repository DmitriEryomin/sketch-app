export const grades = ['5H', '4H', '3H', '2H', 'H', 'HB', 'B', '2B', '3B', '4B', '5B'] as const;
export const inks = { black: '#201e1a', sepia: '#704725' };
export const tools = ['brush', 'pen', 'pencil', 'eraser'] as const;
export const minZoom = 0.05;
export const maxZoom = 32;

export type Grade = typeof grades[number];
export type Tool = typeof tools[number];
export type Ink = keyof typeof inks;
export type Point = [x: number, y: number, pressure: number];
export type View = { x: number; y: number; scale: number };
export type Stroke = {
  tool: Tool;
  color: Ink;
  grade: Grade;
  thickness: number;
  opacity: number;
  points: Point[];
};
export type Project = { version: 1; strokes: Stroke[]; view: View };
export type Bounds = { left: number; top: number; right: number; bottom: number };

export function strokeBounds({ points, thickness }: Stroke): Bounds {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const [x, y] of points) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  const radius = thickness / 2;
  return { left: left - radius, top: top - radius, right: right + radius, bottom: bottom + radius };
}

export function blankProject(): Project {
  return { version: 1, strokes: [], view: { x: 0, y: 0, scale: 1 } };
}

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function validPoint(point: unknown): point is Point {
  return Array.isArray(point) && point.length === 3 &&
    Number.isFinite(point[0]) && Number.isFinite(point[1]) && inRange(point[2], 0, 1);
}

function validStroke(stroke: unknown): stroke is Stroke {
  return isRecord(stroke) && tools.some(tool => tool === stroke.tool) &&
    typeof stroke.color === 'string' && Object.hasOwn(inks, stroke.color) &&
    grades.some(grade => grade === stroke.grade) && inRange(stroke.thickness, 1, 80) &&
    inRange(stroke.opacity, 0.01, 1) && Array.isArray(stroke.points) &&
    stroke.points.length > 0 && stroke.points.every(validPoint);
}

export function validateProject(project: unknown): Project {
  if (!isRecord(project) || project.version !== 1) {
    throw new Error('Unsupported or missing project version.');
  }
  const { view, strokes } = project;
  if (!isRecord(view) || typeof view.x !== 'number' || typeof view.y !== 'number' ||
      !Number.isFinite(view.x) || !Number.isFinite(view.y) ||
      !inRange(view.scale, minZoom, maxZoom) || !Array.isArray(strokes) ||
      !strokes.every(validStroke)) {
    throw new Error('The project contains invalid drawing data.');
  }
  return { version: 1, strokes, view: { x: view.x, y: view.y, scale: view.scale } };
}

function markStyle(stroke: Stroke, pressure: number): [number, number] {
  const { tool, thickness, opacity } = stroke;
  if (tool === 'eraser') return [thickness * (0.25 + 0.75 * pressure) / 2, 1];
  if (tool === 'pen') return [thickness * (0.2 + 0.8 * pressure) / 2, opacity];
  if (tool === 'brush') {
    return [thickness * (0.15 + 0.85 * pressure) / 2, opacity * (0.2 + 0.8 * pressure)];
  }
  const softness = grades.indexOf(stroke.grade) / (grades.length - 1);
  return [thickness * (0.45 + 0.55 * softness) / 2,
    opacity * (0.25 + 0.75 * softness) * (0.2 + 0.8 * pressure)];
}

// Assemble translucent strokes on their own layer so adjoining segments share
// coverage without darkening the drawing at every pointer sample.
type Mark = { x: number; y: number; radius: number; alpha: number; color: string };
let translucentLayer: CanvasRenderingContext2D | undefined;

function drawTranslucentStroke(ctx: CanvasRenderingContext2D, stroke: Stroke, bounds: Bounds) {
  translucentLayer ??= document.createElement('canvas').getContext('2d') ?? undefined;
  if (!translucentLayer) throw new Error('Canvas 2D is unavailable.');
  const layer = translucentLayer;
  const { left, top, right, bottom } = bounds;
  const width = right - left;
  const height = bottom - top;
  if (layer.canvas.width < width || layer.canvas.width > ctx.canvas.width) {
    layer.canvas.width = Math.min(ctx.canvas.width, Math.max(width, layer.canvas.width * 2));
  }
  if (layer.canvas.height < height || layer.canvas.height > ctx.canvas.height) {
    layer.canvas.height = Math.min(ctx.canvas.height, Math.max(height, layer.canvas.height * 2));
  }
  layer.resetTransform();
  layer.clearRect(0, 0, width, height);
  const { a, b, c, d, e, f } = ctx.getTransform();
  layer.setTransform(a, b, c, d, e - left, f - top);
  layer.globalCompositeOperation = 'lighter';

  const points: Mark[] = [];
  const ink = inks[stroke.color];
  for (const [x, y, pressure] of stroke.points) {
    const [radius, alpha] = markStyle(stroke, pressure);
    const color = ink + Math.round(alpha * 255).toString(16).padStart(2, '0');
    const point = { x, y, radius, alpha, color };
    const last = points.at(-1);
    if (last?.x === x && last.y === y) {
      if (alpha >= last.alpha) points[points.length - 1] = point;
    } else {
      points.push(point);
    }
  }
  const first = points[0];
  const firstColor = first.color;
  if (points.length === 1) {
    layer.fillStyle = firstColor;
    layer.beginPath();
    layer.arc(first.x, first.y, first.radius, 0, Math.PI * 2);
    layer.fill();
  } else {
    const normals: [number, number][] = [];
    const uniform = points.every(point => point.color === firstColor);
    if (uniform) {
      layer.fillStyle = firstColor;
      layer.beginPath();
    }
    for (let i = 1; i < points.length; i++) {
      const dx = points[i].x - points[i - 1].x;
      const dy = points[i].y - points[i - 1].y;
      const length = Math.hypot(dx, dy);
      normals.push([-dy / length, dx / length]);
    }
    const edges = points.map((point, index) => {
      const incoming = normals[Math.max(0, index - 1)];
      const outgoing = normals[Math.min(index, normals.length - 1)];
      const nx = incoming[0] + outgoing[0];
      const ny = incoming[1] + outgoing[1];
      const turn = Math.hypot(nx, ny);
      const [x, y] = turn < 0.1 ? outgoing : [nx / turn, ny / turn];
      return [x * point.radius, y * point.radius];
    });

    for (let i = 1; i < points.length; i++) {
      const from = points[i - 1];
      const to = points[i];
      const [fx, fy] = edges[i - 1];
      const [tx, ty] = edges[i];
      const startColor = from.color;
      const endColor = to.color;
      if (!uniform) {
        layer.fillStyle = startColor;
        if (startColor !== endColor) {
          const gradient = layer.createLinearGradient(from.x, from.y, to.x, to.y);
          gradient.addColorStop(0, startColor);
          gradient.addColorStop(1, endColor);
          layer.fillStyle = gradient;
        }
        layer.beginPath();
      }

      layer.moveTo(from.x - fx, from.y - fy);
      layer.lineTo(to.x - tx, to.y - ty);
      if (i === points.length - 1) {
        const angle = Math.atan2(ty, tx);
        layer.arc(to.x, to.y, to.radius, angle - Math.PI, angle);
      }
      layer.lineTo(to.x + tx, to.y + ty);
      layer.lineTo(from.x + fx, from.y + fy);
      if (i === 1) {
        const angle = Math.atan2(fy, fx);
        layer.arc(from.x, from.y, from.radius, angle, angle + Math.PI);
      }
      layer.closePath();
      if (!uniform) layer.fill();
    }
    if (uniform) layer.fill();
  }
  ctx.save();
  ctx.resetTransform();
  ctx.drawImage(layer.canvas, 0, 0, width, height, left, top, width, height);
  ctx.restore();
}

export function drawStroke(ctx: CanvasRenderingContext2D, stroke: Stroke, bounds: Bounds) {
  if (stroke.tool === 'brush' || stroke.tool === 'pencil') {
    drawTranslucentStroke(ctx, stroke, bounds);
    return;
  }
  const erase = stroke.tool === 'eraser';
  ctx.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
  ctx.fillStyle = inks[stroke.color];
  let previous: [number, number] | undefined;
  let previousRadius = 0;
  for (const [x, y, pressure] of stroke.points) {
    const [radius, alpha] = markStyle(stroke, pressure);
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    if (previous) {
      // Join adjacent samples with a tapered segment, then round the end.
      const [px, py] = previous;
      const distance = Math.hypot(x - px, y - py);
      if (distance > 0) {
        const nx = (py - y) / distance;
        const ny = (x - px) / distance;
        ctx.moveTo(px - nx * previousRadius, py - ny * previousRadius);
        ctx.lineTo(x - nx * radius, y - ny * radius);
        ctx.lineTo(x + nx * radius, y + ny * radius);
        ctx.lineTo(px + nx * previousRadius, py + ny * previousRadius);
        ctx.closePath();
      }
    }
    ctx.moveTo(x + radius, y);
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
    previous = [x, y];
    previousRadius = radius;
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
}
