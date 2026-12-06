import { drawStroke, strokeBounds } from './sketch.js';
import type { Bounds, Project, Stroke, View } from './sketch.js';

type RasterView = View & { scaleY: number; width: number; height: number };
type Tile = {
  view: RasterView;
  gutter: number;
  paintedCount: number;
  context?: CanvasRenderingContext2D;
};
type TilePair = { first: Tile; second: Tile; raster: Tile };
type VisibleTiles = {
  density: number;
  tiles: Tile[];
  pending: Set<Tile>;
  presented: Set<Tile>;
};
type Viewport = {
  view: RasterView;
  strokeCount: number;
  tiles: VisibleTiles;
};

const tileSize = 1024;
const tileGutter = 2;
// About 96 MiB of backing pixels when every cached tile contains ink.
const tileCacheLimit = 24;

function canvasContext(canvas = document.createElement('canvas')): CanvasRenderingContext2D {
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas 2D is unavailable.');
  return context;
}

function sizeCanvas(canvas: HTMLCanvasElement, { width, height }: RasterView) {
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
}

function sameRaster(first: RasterView | undefined, second: RasterView): boolean {
  return first !== undefined && first.x === second.x && first.y === second.y &&
    first.scale === second.scale && first.scaleY === second.scaleY &&
    first.width === second.width && first.height === second.height;
}

function pixelBounds(bounds: Bounds, view: RasterView): Bounds | undefined {
  // Pad for antialiasing and round outwards to keep blits on device pixels.
  const left = Math.max(0, Math.floor(bounds.left * view.scale + view.x) - 2);
  const top = Math.max(0, Math.floor(bounds.top * view.scaleY + view.y) - 2);
  const right = Math.min(view.width, Math.ceil(bounds.right * view.scale + view.x) + 2);
  const bottom = Math.min(view.height, Math.ceil(bounds.bottom * view.scaleY + view.y) + 2);
  if (left < right && top < bottom) return { left, top, right, bottom };
}

function union(first: Bounds | undefined, second: Bounds | undefined): Bounds | undefined {
  if (!first || !second) return first ?? second;
  return {
    left: Math.min(first.left, second.left), top: Math.min(first.top, second.top),
    right: Math.max(first.right, second.right), bottom: Math.max(first.bottom, second.bottom)
  };
}

function rasterTransform(ctx: CanvasRenderingContext2D, view: RasterView) {
  ctx.setTransform(view.scale, 0, 0, view.scaleY, view.x, view.y);
}

function releaseTile(tile: Tile) {
  if (!tile.context) return;
  tile.context.canvas.width = 1;
  tile.context.canvas.height = 1;
}

export class SketchRenderer {
  private readonly screen: CanvasRenderingContext2D;
  private committed = canvasContext();
  private fallback = canvasContext();
  private fallbackView?: { view: RasterView; strokeCount: number; density: number };
  private viewport?: Viewport;
  private pair?: TilePair;
  private readonly cache = new Map<string, Tile>();
  private readonly bounds = new WeakMap<Stroke, Bounds>();
  private initialStrokeCount = 0;
  private knownStrokeCount = 0;
  private pixelRatio = 1;
  private pixelsPerCssX = 1;
  private pixelsPerCssY = 1;
  private screenInvalid = true;
  private previewBounds?: Bounds;

  constructor(private readonly canvas: HTMLCanvasElement, private project: Project) {
    this.screen = canvasContext(canvas);
  }

  loadProject(project: Project) {
    this.project = project;
    this.initialStrokeCount = this.knownStrokeCount = project.strokes.length;
    const temporaryTile = this.viewport?.tiles.tiles[0];
    if (temporaryTile?.gutter === 0) releaseTile(temporaryTile);
    if (this.pair) releaseTile(this.pair.raster);
    this.pair = undefined;
    for (const tile of this.cache.values()) releaseTile(tile);
    this.cache.clear();
    this.viewport = undefined;
    this.fallback.canvas.width = 1;
    this.fallback.canvas.height = 1;
    this.fallbackView = undefined;
    this.screenInvalid = true;
    this.previewBounds = undefined;
  }

  resize(): boolean {
    const ratio = window.devicePixelRatio || 1;
    const { width, height } = this.canvas.getBoundingClientRect();
    const pixelWidth = Math.max(1, Math.round(width * ratio));
    const pixelHeight = Math.max(1, Math.round(height * ratio));
    const x = width > 0 ? pixelWidth / width : ratio;
    const y = height > 0 ? pixelHeight / height : ratio;
    if (pixelWidth === this.canvas.width && pixelHeight === this.canvas.height &&
        x === this.pixelsPerCssX && y === this.pixelsPerCssY && ratio === this.pixelRatio) return false;
    if (pixelWidth !== this.canvas.width) this.canvas.width = pixelWidth;
    if (pixelHeight !== this.canvas.height) this.canvas.height = pixelHeight;
    this.pixelRatio = ratio;
    this.pixelsPerCssX = x;
    this.pixelsPerCssY = y;
    this.screenInvalid = true;
    return true;
  }

  private strokeRegion(stroke: Stroke, view: RasterView): Bounds | undefined {
    let bounds = this.bounds.get(stroke);
    if (!bounds) {
      bounds = strokeBounds(stroke);
      this.bounds.set(stroke, bounds);
    }
    return pixelBounds(bounds, view);
  }

  private visibleTiles(view: RasterView, density: number): VisibleTiles {
    const stepX = tileSize * view.scale / density;
    const stepY = tileSize * view.scaleY / density;
    const left = Math.floor(-view.x / stepX);
    const top = Math.floor(-view.y / stepY);
    const right = Math.ceil((view.width - view.x) / stepX);
    const bottom = Math.ceil((view.height - view.y) / stepY);
    const coordinates = [left, top, right, bottom].map(coordinate => coordinate * tileSize);
    let tiles: Tile[] = [];
    if (!coordinates.every(Number.isSafeInteger) || right <= left || bottom <= top) {
      // A file can contain offsets beyond the precision of world tile coordinates.
      tiles = [{ view, gutter: 0, paintedCount: 0 }];
    } else {
      const visible: { tile: Tile; distance: number }[] = [];
      const centerX = (view.width / 2 - view.x) / stepX;
      const centerY = (view.height / 2 - view.y) / stepY;
      for (let row = top; row < bottom; row++) {
        for (let column = left; column < right; column++) {
          const key = `${density}:${column}:${row}`;
          const tile = this.cache.get(key) ?? {
            view: {
              x: tileGutter - column * tileSize, y: tileGutter - row * tileSize,
              scale: density, scaleY: density,
              width: tileSize + 2 * tileGutter, height: tileSize + 2 * tileGutter
            },
            gutter: tileGutter,
            paintedCount: 0
          };
          // Map insertion order makes recently visible tiles the last to be dropped.
          this.cache.delete(key);
          this.cache.set(key, tile);
          const distance = (column + 0.5 - centerX) ** 2 + (row + 0.5 - centerY) ** 2;
          visible.push({ tile, distance });
        }
      }
      visible.sort((a, b) => a.distance - b.distance);
      tiles = visible.map(({ tile }) => tile);
      const limit = Math.max(tileCacheLimit, tiles.length);
      for (const [key, tile] of this.cache) {
        if (this.cache.size <= limit) break;
        releaseTile(tile);
        this.cache.delete(key);
      }
    }
    return {
      density, tiles,
      pending: new Set(tiles.filter(tile => tile.paintedCount < this.project.strokes.length)),
      presented: new Set()
    };
  }

  private noteNewStrokes() {
    const { strokes } = this.project;
    if (this.knownStrokeCount === strokes.length) return;
    const visible = this.viewport?.tiles;
    if (visible) {
      // The viewport already has the older strokes. Only intersecting tiles
      // need to catch up with the edits before their cached pixels are reused.
      for (const tile of visible.tiles) {
        if (tile.paintedCount !== this.knownStrokeCount) continue;
        let hasInk = false;
        for (let index = this.knownStrokeCount; index < strokes.length; index++) {
          if (this.strokeRegion(strokes[index], tile.view)) {
            hasInk = true;
            break;
          }
        }
        if (hasInk) visible.pending.add(tile);
        else tile.paintedCount = strokes.length;
      }
    }
    this.knownStrokeCount = strokes.length;
  }

  private paintTile(tile: Tile, deadline: number): boolean {
    const { strokes } = this.project;
    while (tile.paintedCount < strokes.length) {
      const stroke = strokes[tile.paintedCount++];
      const region = this.strokeRegion(stroke, tile.view);
      if (region) {
        if (!tile.context) {
          tile.context = canvasContext();
          sizeCanvas(tile.context.canvas, tile.view);
          rasterTransform(tile.context, tile.view);
        }
        drawStroke(tile.context, stroke, region);
      }
      if (tile.paintedCount < strokes.length && performance.now() >= deadline) return false;
    }
    return true;
  }

  private startPair(first: Tile, pending: Set<Tile>): TilePair | undefined {
    if (!first.gutter || first.paintedCount !== 0) return;
    for (const second of pending) {
      if (second.paintedCount !== 0 || !second.gutter) continue;
      const { view } = first;
      const dx = Math.abs(view.x - second.view.x);
      const dy = Math.abs(view.y - second.view.y);
      if (dx + dy !== tileSize || (dx > 0 && dy > 0)) continue;
      // Neighboring cold tiles can share a raster pass for crossing strokes.
      const raster = {
        view: {
          ...view, x: Math.max(view.x, second.view.x), y: Math.max(view.y, second.view.y),
          width: view.width + dx, height: view.height + dy
        },
        gutter: first.gutter,
        paintedCount: 0
      };
      return { first, second, raster };
    }
  }

  private finishPair({ first, second, raster }: TilePair) {
    for (const tile of [first, second]) {
      if (raster.context) {
        const ctx = canvasContext();
        const { width, height } = tile.view;
        sizeCanvas(ctx.canvas, tile.view);
        ctx.drawImage(
          raster.context.canvas, raster.view.x - tile.view.x, raster.view.y - tile.view.y,
          width, height, 0, 0, width, height
        );
        rasterTransform(ctx, tile.view);
        tile.context = ctx;
      }
      tile.paintedCount = raster.paintedCount;
    }
    releaseTile(raster);
  }

  private drawTile(tile: Tile, view: RasterView): Bounds | undefined {
    const scaleX = view.scale / tile.view.scale;
    const scaleY = view.scaleY / tile.view.scaleY;
    const x = view.x - tile.view.x * scaleX;
    const y = view.y - tile.view.y * scaleY;
    const { gutter } = tile;
    const { width, height } = tile.view;
    const left = Math.max(0, Math.round(view.x + (gutter - tile.view.x) * scaleX));
    const top = Math.max(0, Math.round(view.y + (gutter - tile.view.y) * scaleY));
    const right = Math.min(view.width, Math.round(view.x + (width - gutter - tile.view.x) * scaleX));
    const bottom = Math.min(view.height, Math.round(view.y + (height - gutter - tile.view.y) * scaleY));
    if (left >= right || top >= bottom) return;
    const ctx = this.committed;
    ctx.resetTransform();
    ctx.clearRect(left, top, right - left, bottom - top);
    if (tile.context) {
      // Draw the gutter through an integer device-pixel clip so adjacent
      // tiles sample ink across their edges without gaps or double blending.
      ctx.save();
      ctx.beginPath();
      ctx.rect(left, top, right - left, bottom - top);
      ctx.clip();
      ctx.drawImage(tile.context.canvas, x, y, width * scaleX, height * scaleY);
      ctx.restore();
    }
    return { left, top, right, bottom };
  }

  private applyStrokes(ctx: CanvasRenderingContext2D, view: RasterView, from: number): Bounds | undefined {
    let damage: Bounds | undefined;
    rasterTransform(ctx, view);
    for (let index = from; index < this.project.strokes.length; index++) {
      const stroke = this.project.strokes[index];
      const region = this.strokeRegion(stroke, view);
      if (!region) continue;
      drawStroke(ctx, stroke, region);
      damage = union(damage, region);
    }
    return damage;
  }

  private changeViewport(view: RasterView, density: number): Viewport {
    const previous = this.viewport;
    if (previous && previous.tiles.presented.size === previous.tiles.tiles.length) {
      [this.committed, this.fallback] = [this.fallback, this.committed];
      this.fallbackView = { view: previous.view, strokeCount: previous.strokeCount, density: previous.tiles.density };
    }
    if (previous?.tiles.tiles[0]?.gutter === 0) releaseTile(previous.tiles.tiles[0]);
    const tiles = this.visibleTiles(view, density);
    if (this.pair && (!tiles.pending.has(this.pair.first) || !tiles.pending.has(this.pair.second))) {
      releaseTile(this.pair.raster);
      this.pair = undefined;
    }
    sizeCanvas(this.committed.canvas, view);
    this.committed.resetTransform();
    this.committed.clearRect(0, 0, view.width, view.height);
    if (tiles.pending.size) {
      const fallback = this.fallbackView;
      if (fallback) {
        const scaleX = view.scale / fallback.view.scale;
        const scaleY = view.scaleY / fallback.view.scaleY;
        this.committed.drawImage(
          this.fallback.canvas, view.x - fallback.view.x * scaleX, view.y - fallback.view.y * scaleY,
          fallback.view.width * scaleX, fallback.view.height * scaleY
        );
      }
      this.applyStrokes(this.committed, view, fallback?.strokeCount ?? this.initialStrokeCount);
    }
    for (const tile of tiles.tiles) {
      if (!tiles.pending.has(tile)) {
        this.drawTile(tile, view);
        tiles.presented.add(tile);
      }
    }
    return { view, tiles, strokeCount: this.project.strokes.length };
  }

  private refine(viewport: Viewport): Bounds | undefined {
    let damage: Bounds | undefined;
    const deadline = performance.now() + 6;
    const { tiles } = viewport;
    const present = (tile: Tile) => {
      tiles.pending.delete(tile);
      // Edits were already painted on the viewport, so a tile that was
      // already presented can catch up without touching the screen again.
      if (!tiles.presented.has(tile)) {
        damage = union(damage, this.drawTile(tile, viewport.view));
        tiles.presented.add(tile);
      }
    };
    for (const tile of tiles.pending) {
      const pair = this.pair ?? this.startPair(tile, tiles.pending);
      if (pair) {
        this.pair = pair;
        if (!this.paintTile(pair.raster, deadline)) break;
        this.finishPair(pair);
        this.pair = undefined;
        present(pair.first);
        present(pair.second);
      } else {
        if (!this.paintTile(tile, deadline)) break;
        present(tile);
      }
      if (performance.now() >= deadline) break;
    }
    return damage;
  }

  render(active: Stroke | undefined, navigating: boolean): boolean {
    const { view, strokes } = this.project;
    const raster = {
      x: view.x * this.pixelsPerCssX,
      y: view.y * this.pixelsPerCssY,
      scale: view.scale * this.pixelsPerCssX,
      scaleY: view.scale * this.pixelsPerCssY,
      width: this.canvas.width,
      height: this.canvas.height
    };
    // Two raster levels per doubling let nearby zoom values reuse the same pixels.
    const density = this.pixelRatio * 2 ** (Math.round(Math.log2(view.scale) * 2) / 2);
    this.noteNewStrokes();
    const changed = !sameRaster(this.viewport?.view, raster) || this.viewport?.tiles.density !== density;
    const viewport = changed || !this.viewport ? this.changeViewport(raster, density) : this.viewport;
    this.viewport = viewport;
    const preview = active && pixelBounds(strokeBounds(active), raster);
    let damage = union(this.previewBounds, preview);
    if (changed || this.screenInvalid) damage = { left: 0, top: 0, right: raster.width, bottom: raster.height };
    if (viewport.strokeCount < strokes.length) {
      damage = union(damage, this.applyStrokes(this.committed, raster, viewport.strokeCount));
      viewport.strokeCount = strokes.length;
    }
    // Avoid starting cold tiles at every zoom level while the wheel is moving.
    const refineNow = !navigating || this.fallbackView?.density === density;
    if (refineNow) damage = union(damage, this.refine(viewport));
    if (damage) {
      const { left, top, right, bottom } = damage;
      const width = right - left;
      const height = bottom - top;
      this.screen.resetTransform();
      this.screen.clearRect(left, top, width, height);
      this.screen.drawImage(this.committed.canvas, left, top, width, height, left, top, width, height);
      if (active && preview) {
        rasterTransform(this.screen, raster);
        drawStroke(this.screen, active, preview);
      }
    }
    this.previewBounds = preview;
    this.screenInvalid = false;
    return refineNow && viewport.tiles.pending.size > 0;
  }
}
