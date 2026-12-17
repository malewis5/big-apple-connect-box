# Contributing

Questions, problems, corrections and pull requests are welcome.

- **Something is wrong or unclear:** open an
  [issue](https://github.com/malewis5/big-apple-connect-box/issues).
- **A security problem:** report it privately. See [SECURITY.md](SECURITY.md).
- **A change:** open a pull request. For anything large, open an issue first
  so we can agree on the approach before you spend time on it.

## Set up

[The repository](README.md#the-repository) in the README lists what to
install and the commands to build, test and run the apps.

## Pull requests

- Changes reach `main` only through pull requests, and the maintainer
  merges them.
- CI checks have to pass before merging:
  - `Vercel CI` runs lint and build for the website (`apps/web`) through
    Turborepo. Run them yourself with `pnpm lint` and `pnpm build`.
  - The `web-database` job checks [Drizzle migrations](apps/web/README.md#postgresql-migrations)
    and runs the web tests against disposable PostgreSQL databases. Run
    `BAC_TEST_POSTGRES_BIN="$(pg_config --bindir)" pnpm --filter web test` locally.
  - GitHub Actions `ci` runs `go vet`, `go test`, and the Linux `arm64` build
    for the measuring program (`apps/box`). Run them yourself from `apps/box`
    with `go vet ./...`, `go test -count=1 ./...`, and
    `GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -o /dev/null .`.
- Pull requests are squashed into one commit, and the title becomes the
  commit message. Write it as a
  [Conventional Commit](https://www.conventionalcommits.org):
  `fix: ...` for a fix, `feat: ...` for a new capability, `docs: ...` for
  words only. Name the app when it helps: `fix(web): ...`. The changelog
  and version numbers are made from these titles.
- Write for a reader who is new to the project: plain words, in the code
  comments too.

## License

The project is [Apache-2.0](LICENSE). By contributing, you agree that your
contribution is released under the same license.
