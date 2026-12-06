import { readFile, writeFile } from 'node:fs/promises';

const read = name => readFile(new URL('dist/' + name, import.meta.url), 'utf8');
const [page, styles, drawing, rendering, recovery, app] = await Promise.all(
  ['index.html', 'style.css', 'sketch.js', 'rendering.js', 'recovery.js', 'app.js'].map(read)
);

const stylesheet = '<link rel="stylesheet" href="style.css">';
const entry = '<script type="module" src="app.js"></script>';
if (!page.includes(stylesheet) || !page.includes(entry)) {
  throw new Error('The offline build could not find the stylesheet or app entry in index.html.');
}

// Keep the local file self-contained so opening it needs no module requests.
const scripts = [drawing, rendering, recovery, app].map(source =>
  source.replace(/^import .+ from '\.\/[^']+';\r?\n/gm, '').replace(/^export /gm, '')
).join('\n');
if (/^\s*(?:import|export)\b/m.test(scripts) || /<\/script/i.test(scripts)) {
  throw new Error('The offline build encountered a script it cannot inline.');
}

const offline = page
  .replace(stylesheet, () => '<style>\n' + styles + '</style>')
  .replace(entry, '')
  .replace('</body>', () => '<script type="module">\n' + scripts + '</script>\n</body>');

await writeFile(new URL('Sketch.html', import.meta.url), offline);
