# AUR packaging

This directory maintains the [`n1code-bin`](https://aur.archlinux.org/packages/n1code-bin) and
[`n1code-nightly-bin`](https://aur.archlinux.org/packages/n1code-nightly-bin) packages for N1 Code.
Both repackage the x86_64 `N1-Code-*.AppImage` asset from `LyaQanYi/N1Code` GitHub Releases and
install cleanly alongside upstream `t3code-bin`.

## Publishing

Run `packaging/aur/scripts/release.sh` on x86_64 Arch Linux to update the matching stable or nightly
`PKGBUILD` with the release version, asset name, and SHA-256 checksum, build the package, regenerate
`.SRCINFO`, and optionally push to the AUR when `AUR_SSH_PRIVATE_KEY` is set.

To validate a release on Arch Linux:

```bash
sudo pacman -Syu --needed base-devel github-cli jq namcap
GH_TOKEN=$(gh auth token) RELEASE_TAG=v0.1.0 \
  packaging/aur/scripts/release.sh
```
