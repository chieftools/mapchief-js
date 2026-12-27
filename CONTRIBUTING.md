# Contributing

Bug reports and pull requests are welcome. For questions about your account or
your API key, mail hello@chief.app instead.

## Working on the SDK

```sh
npm install
npm run lint
npm test
npm run build
```

- `src/types.ts` is generated from the public API reference. Run
  `npm run gen-types` to update it. Don't edit it by hand.
- The 3D engine (`@chieftools/mapchief-engine`) is a separate, closed source
  package. `package.json` pins one exact version, and `ENGINE_VERSION` in
  `src/gl.ts` must say the same.
- Code written for a MapLibre map has to keep working on both maps that
  `createMap()` can return.

## Releasing

GitHub Actions publishes the package to npm and GitHub Packages
(`.github/workflows/release.yml`). npm trusts that workflow, so nobody needs an
npm token.

1. If the engine changed, release it first and wait until npm shows the new
   version. Then update the version in `package.json` and `ENGINE_VERSION`.
2. Run `npm version <version> --no-git-tag-version`, then `npm install`. Set the
   same version in `src/version.ts`, and commit.
3. Push the commit, then the tag: `git tag v<version> && git push origin v<version>`.

npm scans every new version, so it can take a while before you can install it.
