# Contributing

Thanks for helping. Bug reports, docs fixes and new tools are all welcome.

Be kind and assume good intent. Security problems go through [SECURITY.md](SECURITY.md), never a public issue.

## Before you start

- **Open an issue first** for anything bigger than a small fix, so we can agree on the approach before you write it.
- **One owner per deployment** is a design choice: each person runs their own Worker with their own Spotify app. Multi-tenant hosting is out of scope.
- **Smallest scopes.** A new tool that needs a new Spotify scope makes every existing user sign in again; say so in the issue.

## Set up

You need Node.js 22 or newer (see `.nvmrc`). No Cloudflare or Spotify account is needed to develop: the tests run in `workerd` against a simulated Spotify.

```sh
git clone https://github.com/<you>/spotify-mcp.git
cd spotify-mcp
npm ci
cp .dev.vars.example .dev.vars   # test-only values, never deployed
npm run typecheck
npm test
npm run build                    # wrangler dry run
```

## Making a change

1. Branch from `main`.
2. Add or update a test that fails without your change. Tests talk to `test/fake-spotify.ts`, never to the real Spotify.
3. Run `npm run typecheck`, `npm test` and `npm run build`. CI runs the same.
4. Update the README when tool behavior changes, and add a line under **Unreleased** in [CHANGELOG.md](CHANGELOG.md).

## Commits

- Format: `type(scope): description`, for example `fix(player): keep device_id on seek`. Types: `feat`, `fix`, `docs`, `test`, `refactor`, `chore`, `ci`.
- Every commit should build and pass the tests on its own.

## Pull requests

- Keep each PR to one topic, and fill in the template.
- Never paste tokens, client secrets or Spotify user IDs into issues, PRs, tests or logs.

## License

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
