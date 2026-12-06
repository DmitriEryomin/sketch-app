import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blankProject, validateProject } from '../dist/sketch.js';

const sketch = {
  version: 1,
  view: { x: -40, y: 120, scale: 2 },
  strokes: [
    { tool: 'pencil', color: 'sepia', grade: '2B', thickness: 5, opacity: 0.85,
      points: [[-5, 2, 0.1], [6, 9, 0.75]] },
    { tool: 'eraser', color: 'black', grade: 'HB', thickness: 24, opacity: 1,
      points: [[1, 2, 0.5]] },
  ],
};

test('projects round-trip through the saved JSON format', () => {
  for (const project of [blankProject(), sketch]) {
    assert.deepEqual(validateProject(JSON.parse(JSON.stringify(project))), project);
  }
});

test('accepts version 1 data saved in legacy .sketch.json files', () => {
  const legacy = JSON.parse(`{
    "version": 1,
    "strokes": [{"tool":"pen","color":"black","grade":"HB","thickness":4,"opacity":1,"points":[[12,34,0.5]]}],
    "view": {"x":0,"y":0,"scale":1}
  }`);
  assert.deepEqual(validateProject(legacy), legacy);
});

test('rejects unknown project versions and invalid drawing data', () => {
  assert.throws(() => validateProject({ ...sketch, version: 2 }), /Unsupported or missing project version/);
  assert.throws(() => validateProject({ ...sketch, view: { ...sketch.view, scale: 0 } }), /invalid drawing data/);
  for (const points of [[], [[0, 0, 1.1]], [[0, 0]], [[Infinity, 0, 0.5]]]) {
    assert.throws(() => validateProject({
      ...sketch, strokes: [{ ...sketch.strokes[0], points }],
    }), /invalid drawing data/);
  }
});

test('temporary branch protection verification', () => {
  assert.fail('Intentional failure to verify the required CI checks');
});
