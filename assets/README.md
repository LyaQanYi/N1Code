# N1 Code icons

[n1-mark.svg](n1-mark.svg) defines the shared white, slanted N1 glyphs. The background SVG in each release channel's `app-icon.icon/Assets` directory uses the same sky-blue to deep-blue gradient.

Run these commands from the repository root.

```sh
pnpm icons:export
pnpm icons:export:android
pnpm icons:check
```

The export uses the workspace's Sharp dependency to generate macOS, Linux, Windows, iOS, and web assets. It also copies the mark into the layered Icon Composer projects used by iOS, including Nitro. The macOS PNG keeps the 824-pixel icon body centered on a transparent 1024-pixel canvas. The desktop build turns it into an ICNS during packaging.

Android uses full-bleed backgrounds and an N1 foreground sized to fit the adaptive mask. The themed and notification icons use a white silhouette.
