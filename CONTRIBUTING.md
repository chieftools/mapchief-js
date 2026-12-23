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
  package. `package.json` pins one exact version, and `RWGL_VERSION` in
  `src/gl.ts` must say the same.
- Code written for a MapLibre map has to keep working on both maps that
  `createMap()` can return.

## Releasing

1. If the engine changed, publish its new version first. Then update the version
   in `package.json` and `RWGL_VERSION`, and run `npm install`.
2. Set the new version in `package.json` and commit it.
3. Run `npm publish`. It runs the type check, the tests and the build first.
4. Publish the same version to GitHub Packages, for projects that get
   `@chieftools` packages from there:
   `npm publish --@chieftools:registry=https://npm.pkg.github.com/`
5. Tag the commit with the version, and push the commit and the tag.
