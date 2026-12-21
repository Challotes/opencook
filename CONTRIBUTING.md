# Contributing to OpenCook

Anyone can cook. Fork the repo, make your change, open a pull request. That's it.

## How to contribute

1. **Fork** this repo on GitHub.
2. **Make your change** in your fork. Using an AI assistant? Point it at `CLAUDE.md` first — it explains the whole project.
3. **Open a pull request** back to this repo and say what you changed and why.

The maintainer will run it, may adjust it, and merges what fits. Edits made to your work are added as separate commits, so the record always shows what you did.

Not a coder? Ideas, designs and mockups are welcome too — post them on [opencook.fun](https://opencook.fun) or open an issue.

## Credit

Every merged contribution is permanently recorded in the git history under your GitHub account. Merges always keep your original commits (no squashing), so your work stays attributed to you.

**Optional — where to send rewards:** if you'd like any future rewards to reach you, add this line to your GitHub profile bio:

```
OpenCook: <your BSV address>
```

You can add it any time, now or later. Your contributions are recorded either way.

## Pulling code from other forks

Any OpenCook fork can pull code from any other fork without asking first. Everything is MIT. The one condition: credit the people whose work you used.

1. **Find the commit** in the other fork. Note the full 40-character sha.
2. **Bring it in.** Use `git cherry-pick -x <sha>` if you want the commit unchanged. If you only keep part of it, or rewrite it your way, make your own commit.
3. **Add trailers** to the commit message (table below). Imported commit messages stay as they were.
4. **Keep your own edits separate.** If you trim or change a cherry-picked commit, do it in a follow-up commit so the original stays intact.
5. **Open the PR** titled `Pull from <owner>/<repo>: <summary>`. Answer the PR question: "Did any part of this come from another repo, person, post or conversation?"

### Trailers

| Situation | Trailers |
|---|---|
| Unchanged commit (cherry-pick) | `Based-on: <owner>/<repo>@<full sha>` and `Co-authored-by:` |
| Partial pick (some of their lines survive) | `Co-authored-by:` and `Based-on:` |
| You rewrote their approach by hand | `Design-by:` and `Based-on:` |
| Idea only | `Idea-by:` |
| Bug report | `Reported-by:` and `Based-on: <owner>/<repo>#<issue>` |
| Someone reviewed it | `Reviewed-by:` |
| Idea came from a board post | `Based-on: post:<cid>` (or `url:<link>` for sources off the board). Optional. |

Name people by their GitHub numeric id, in the noreply form: `<id>+<login>@users.noreply.github.com`. Handles change, ids don't, and no personal email ends up in the repo. Find an id at `https://api.github.com/users/<login>`.

AI assistants (such as a Claude co-author line) are tooling, not contributors, and aren't counted.

### Example: cherry-pick

`octocat` fixed a bug in their fork. You want the fix as it is.

```bash
git remote add octocat https://github.com/octocat/opencook.git
git fetch octocat
git cherry-pick -x 1111111111111111111111111111111111111111
git commit --amend --no-edit \
  --trailer "Based-on: octocat/opencook@1111111111111111111111111111111111111111" \
  --trailer "Co-authored-by: octocat <583231+octocat@users.noreply.github.com>"
```

Do the amend straight after the pick, before you push or build on it. The commit keeps octocat as author and the original message, and `-x` adds a `(cherry picked from commit …)` line. If you want to trim it, make a new commit on top.

### Example: hand rewrite

`octocat` solved a problem in a way you like, but you wrote the code yourself.

```
fix(feed): keep scroll position when older posts load

Design-by: octocat <583231+octocat@users.noreply.github.com>
Based-on: octocat/opencook@2222222222222222222222222222222222222222
```

### Example: adding credit later

You merged a change and later realise it came from octocat's fork. Don't rewrite history. Add an empty commit:

```bash
git commit --allow-empty -m "credit: scroll fix

Credit-for: 3333333333333333333333333333333333333333
Design-by: octocat <583231+octocat@users.noreply.github.com>
Based-on: octocat/opencook@2222222222222222222222222222222222222222"
```

`Credit-for` is the sha of the commit that should have carried the credit.

### Checking

`scripts/attribution-audit.sh` flags code that matches another fork but carries no credit. Usage: `scripts/attribution-audit.sh <remote-or-url> [their-branch]`. The maintainer runs it on incoming changes and from time to time against other forks. You can run it yourself before opening a PR.

Nothing is scored today. The record just has to be good enough to measure fairly later.

## Please

- **Never commit secrets** — no keys, passwords or `.env` files.
- **Ask first** (open an issue) before adding new libraries, or changing anything that handles money, keys or identity (`src/services/bsv/`, `src/services/fairness/`, `src/app/api/boot-confirm/`). These get a careful security review.
- **Commit `package-lock.json` with any `package.json` change.** The site is built with `npm ci`, which installs exactly what the lockfile says and fails the build if the two disagree.
- **Don't reformat files you didn't change.** Mass reformatting makes it harder to see who wrote what.
- **Keep the history intact if you fork.** Fork rather than copy, and don't rewrite or squash past commits, so everyone's credit travels with the code.

## The fine print

- Contributions are licensed under this project's [MIT License](LICENSE), the same as the rest of the code.
- Contributing is voluntary. It does not create any employment, contractor, partnership or ownership relationship.
- Any future reward is at the maintainer's sole discretion, may never happen, and the method may change. Nothing here is a promise of payment, equity, revenue share, or any claim on the project or its income.

## Security issues

Found a vulnerability? Please don't open a public issue — see [SECURITY.md](SECURITY.md).
