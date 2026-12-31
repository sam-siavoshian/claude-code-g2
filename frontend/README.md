# Frontend

A G2 smart glasses app built with [even-toolkit](https://www.npmjs.com/package/even-toolkit).

## Development

```bash
bun install
bun run dev
```

Open [http://localhost:5173](http://localhost:5173) in your browser. That is the phone page.

[http://localhost:5173/preview/](http://localhost:5173/preview/) also shows what the glasses would show. Arrow keys swipe, Enter taps, Escape double taps.

## Test

```bash
bun test
```

## Test with Simulator

```bash
bunx @evenrealities/evenhub-simulator@latest http://localhost:5173
```

## Build for Even Hub

```bash
bun run build
bunx @evenrealities/evenhub-cli pack app.json dist
```

Upload the generated `.ehpk` file to the Even Hub.
