# Clankwall

A Tampermonkey userscript that blocks accounts on X using [Clankwall](https://clankwall.vogel.dev/) and the **confirmed** entries in [Pieter Levels’ AI reply list](https://levels.io/x-spammers-list-ai-replies).

**Account risk.** [X prohibits scripting its website](https://help.x.com/en/rules-and-policies/x-automation) and may permanently suspend your account. Both lists can make mistakes. Blocking can break follows, including mutual follows. Unblocking won’t restore them.

[Install Clankwall](https://github.com/MaksimPeterburgskiy/clankwall/releases/latest/download/clankwall.user.js) with [Tampermonkey](https://www.tampermonkey.net/).

**Moving from Clankwall Blocker?** Pause it, export your history under **Backup and recovery**, then disable the old copy and reload your X tabs. Install Clankwall, sign in to the same X account and import the backup before starting. Check your counts and exceptions, then resume. Keep the backup private. Never run both copies together.

## Use

Open **Clankwall** on x.com. It starts paused. Set any exceptions by numeric X account ID, then select **Start blocking**. Keep an X tab open. One tab does the work and any tab can pause it. Sleeping or discarded tabs delay progress.

- **Always allow** skips future blocks. **Keep blocked** prevents automatic unblocking.
- Both lists refresh every six hours, even when paused. Valid changes apply automatically. A failed refresh keeps the previous list. Work waits if the last successful check is over 24 hours old.
- Catch-up starts at five seconds between attempts. Regular updates allow 25 attempts per rolling day, at least 15 minutes apart. **Catch up** is available when more than 50 blocks are queued. These limits do not guarantee account safety.
- **Retry** returns failed requests to the queue. Other accounts continue after a failed block is checked. Rate limits and network outages can delay work. Account warnings, login issues and unexpected responses can stop it.
- With **Auto-unblock** on, a confirmed Clankwall block can be undone after 72 hours off both lists and a fresh check. Existing blocks and blocks of uncertain origin stay in place. Uninstalling or resetting leaves X blocks in place and loses local ownership records.

## Data and updates

The script downloads both lists anonymously from `clankwall.vogel.dev` and `blockedforaireply.com`. It uses your signed-in session on `x.com` for relationship checks, blocks and unblocks. History and settings live in Tampermonkey storage per X account. Only import backups you made yourself. Imports start paused.

Tampermonkey checks [release metadata](https://github.com/MaksimPeterburgskiy/clankwall/releases/latest/download/clankwall.meta.js) for newer versions. Enable update checks and automatic installation in Tampermonkey for unattended updates.

## Build and release

Use Node 24 and the pnpm version in `package.json`. Run `pnpm install --frozen-lockfile`, then `pnpm run check` to type-check and build both files in `dist/` twice. For a local build, run `pnpm run build`.

Merge changes to `main` through a pull request after the build check passes. To release, bump the package version in that pull request, then push the matching protected `vX.Y.Z` tag on the merged commit. The workflow verifies the build, uploads a draft and checks its assets before marking it latest. Published assets are immutable. Ship fixes at a higher version.

## License

The X client adapts [OnBloque](https://github.com/filapaise/onbloque-extension). Icons come from [Tabler Icons](https://github.com/tabler/tabler-icons). All three use the MIT license.

```text
MIT License

Copyright (c) 2026 MaksimPeterburgskiy
Copyright (c) 2026 Fil Apaisé (OnBloque)
Copyright (c) 2020-2026 Paweł Kuna (Tabler Icons)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

```
