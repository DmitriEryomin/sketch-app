# Sketch

A local desktop sketchbook with an infinite canvas, pressure-sensitive drawing tools, and editable project files.

## Run on macOS

Install Node.js, Rust through rustup, and Apple's Xcode command line tools. The repository pins the Rust toolchain.

```sh
npm ci
npm run tauri dev
```

Build a macOS application bundle with `npm run tauri build -- --bundles app`. The output is under `src-tauri/target/release/bundle/macos/`. Use `--bundles dmg` to build a disk image. Public distribution requires configuring signing and notarization.

## Projects

**Save As** writes a versioned `.sk` file through a native save dialog. **Open** accepts both `.sk` and the earlier `.sketch.json` files. The app keeps one local recovery sketch. Use **Save As** to keep a portable copy.

Use Space-drag to pan and scroll to zoom. The Pencil has grades from 5H to 5B.

## Browser build

```sh
npm run build
python3 -m http.server 8765 --bind 127.0.0.1 --directory dist
```

The optional `node build-offline.mjs` command generates a standalone `Sketch.html` from the compiled browser build. The frontend uses TypeScript and browser APIs. Tauri handles the desktop shell and native file dialogs.
