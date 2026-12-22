# Documentation site

The source of
[azzappapp.github.io/react-native-skia-video](https://azzappapp.github.io/react-native-skia-video/),
built with [Docusaurus](https://docusaurus.io/). The pages are in `docs/`, the
home page in `src/pages/index.tsx`.

It is a project of its own, outside of the Yarn workspaces of the repository:
use npm, from this directory, with Node 20 or above.

## Local development

```bash
npm ci
npm start
```

This starts a development server and opens the site. Most changes show up
without a restart.

## Build

```bash
npm run build
npm run serve
```

The build fails on a broken link between pages: run it before you open a pull
request, since the CI only builds the site once the change is on `main`.

## Deployment

The [Deploy Docs](../.github/workflows/docs.yml) workflow builds and publishes
the site on GitHub Pages when a change under `docs/` reaches `main`.
