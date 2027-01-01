# Releasing SWARM OS

These steps are for the owner of the repository. They merge, tag and publish, so nobody else, and no agent, should take them without being asked. The example is the first release, 1.3.0.

## Before

1. **Check the version.** `package.json`, `package-lock.json` (twice), `VERSION` in `bridge/swarm-bridge.mjs` and `APP_VERSION` in `app/renderer/swarm-os.html` must agree; a test in `test/mac-shell.test.mjs` compares them. Set `BUILD` in the HTML to the day of the release. After editing the bridge, run `npm run sync-bridge`.
2. **Date the changelog.** Change `## [1.3.0] - Unreleased` to `## [1.3.0] - YYYY-MM-DD`. Keep the `## [Unreleased]` heading above it; a test looks for it.
3. **Decide about signing** (below). Without it the app works, but macOS warns on the first start.

## Release

1. **Merge** the pull request into `main`. If Vercel is connected to the repository, this also puts the web app live. Otherwise deploy it by hand.
2. **Check CI on `main`.** In GitHub's **Actions** tab, open the CI run of the merge. *Tests (Linux)* and *macOS app (build + smoke)* must both be green. *GitHub release* is skipped here, because there is no tag yet.
3. **Try the app.** Download `SWARM-OS-mac` from that run's artifacts, open the `.dmg` and send one message.
4. **Tag the merged commit.** This publishes the release, so check the number twice:

   ```sh
   git switch main
   git pull --ff-only
   node -p "require('./package.json').version"     # must print 1.3.0
   git tag -a v1.3.0 -m "SWARM OS 1.3.0"
   git push origin v1.3.0
   ```

## What the workflow does with the tag

Any tag that starts with `v` starts `.github/workflows/ci.yml` again. It does not compare the tag with the version in the code; the third command above is for that.

1. *Tests (Linux)* runs every suite.
2. *macOS app (build + smoke)* repeats the tests on a Mac, builds a `.dmg` and a `.zip` for Apple Silicon and for Intel, starts the Apple Silicon app and verifies its code signature. The Intel app is built but not started.
3. *GitHub release* replaces the spaces in the file names with dots, writes `SHA256SUMS.txt`, and publishes a release with all files. It is public at once, not a draft. GitHub writes the notes from the merged pull requests; paste the changelog section in afterwards if you prefer it.

If a job fails, nothing is published. For a failure that is not the code's, use **Re-run failed jobs**. Otherwise fix it on `main` and release the next number, such as 1.2.1. Do not move a tag whose release people may have downloaded.

## Signing and notarizing (optional)

Needs a paid Apple Developer account. Add these under **Settings → Secrets and variables → Actions**. Never put them in the repository or a chat.

| Secret | Value |
|---|---|
| `MAC_CERTS` | Your *Developer ID Application* certificate with its private key, exported as `.p12` and encoded: `base64 -i cert.p12 \| pbcopy` |
| `MAC_CERTS_PASSWORD` | The password you set when exporting it |
| `APPLE_ID` | The Apple ID of the developer account |
| `APPLE_APP_SPECIFIC_PASSWORD` | An app-specific password from account.apple.com, not the account's own |
| `APPLE_TEAM_ID` | The ten-character team ID from the developer account |

With `MAC_CERTS` set, the build signs with it, and the three Apple values let it notarize. Without `MAC_CERTS`, the build is signed ad hoc, and people open it as described under *The Mac app* in the README. Check a signed build on a Mac; it should say *accepted* and *Notarized Developer ID*:

```sh
spctl --assess --type execute --verbose=2 "/Applications/SWARM OS.app"
```

## Check the downloads

Put the files and `SHA256SUMS.txt` from the release page in one folder. Every file that is there must say `OK`:

```sh
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
```

This shows that the files arrived as they were published. It does not show who published them; that is what signing is for.

## After

- Open **SWARM OS → Check for Updates...** in the new app. It should say that you have the newest version.
- Open the web app. A tab that was still open says "A new version is ready." when you come back to it. That check compares builds, not tags.
- **Going back is limited.** 1.2 moves the saved data to database version 3. An older build cannot read that and starts empty; the data is still there when 1.2 or later opens again. Export a backup first, and prefer a new fixed version to an old one.
