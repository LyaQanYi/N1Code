# AUR packaging

This directory maintains the [`n1code-bin`](https://aur.archlinux.org/packages/n1code-bin) and
[`n1code-nightly-bin`](https://aur.archlinux.org/packages/n1code-nightly-bin) packages for N1 Code.
Both repackage the x86_64 and ARM64 `N1-Code-*.AppImage` assets from `LyaQanYi/N1Code` GitHub
Releases and install cleanly alongside upstream `t3code-bin`.

## Publishing

Run `packaging/aur/scripts/release.sh` on Arch Linux to update the matching stable or nightly
`PKGBUILD` with the release version, asset names, and SHA-256 checksums, build for the host
architecture, regenerate `.SRCINFO`, and optionally push to the AUR when `AUR_SSH_PRIVATE_KEY` is
set.

To validate a release on Arch Linux:

```bash
sudo pacman -Syu --needed base-devel github-cli jq namcap
GH_TOKEN=$(gh auth token) RELEASE_TAG=v0.1.0 \
  packaging/aur/scripts/release.sh
```
