# Downstream fork

This repository is [jimrandomh/faceclaw](https://github.com/jimrandomh/faceclaw) with an
[Orca client](orca-g2.md) added.

| Branch | Holds |
| --- | --- |
| `main` | Upstream, unchanged. |
| `prateek/orca-g2-client` | The Orca client, based on upstream. |
| `downstream` | What gets built: upstream, the Orca client, and the fork's workflow. |

Work on the client in its branch and merge it into `downstream`. That keeps the client free of
fork-only files, so it can still be offered upstream.

## Take upstream changes

```bash
gh repo sync prateek/faceclaw --branch main
git fetch origin
git switch downstream
git merge origin/main
npm install
npm test
git push
```

If `package-lock.json` conflicts, take upstream's copy and run `npm install`.

## Builds

`.github/workflows/downstream.yml` runs on every push to `downstream`. It runs the tests and lint,
builds a debug Android APK, and archives the iOS app without signing it. The APK and the archive
stay on the run for 14 days.

- **iOS:** the app is `com.prateek.faceclaw`, so it installs beside upstream's. The archive can't be
  installed until it is signed. The Apple Watch app is left out.
- **Android:** the APK has the same app ID as upstream's and a different signature. Remove upstream's
  app before installing it.
- The iOS build number is the run number times 100, plus the attempt. Renaming the workflow file
  restarts it.
