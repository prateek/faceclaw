# Orca tests

```sh
npm test                                                          # includes tests/orca-*.test.cjs
ORCA_CHECKOUT=/path/to/built/orca tests/orca/run-trunk.sh         # the real host
```

## The trunk run

`run-trunk.sh` starts real Orca hosts from `ORCA_CHECKOUT` and drives the shipping client against them. The hosts, transport, pairing, Git repositories, terminals, browser and records are real. The agent is `scripted-acp-agent.cjs`, which Orca runs as Qwen Code, and the presses are simulated.

Use a checkout of its own, built with Orca's `orcad` build, never the installed app:

```sh
git -C ~/code/orca fetch origin main
git -C ~/code/orca worktree add --detach /tmp/orca-trunk origin/main
```

Then, in the new checkout, with Node 24 (it provides `corepack`):

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm run build:mobile-web
node config/scripts/cli-build/build-cli.mjs
corepack pnpm run build:orcad
```

Build again after moving the checkout to another commit. The run uses whatever is in `out/orcad`, while its logs name the checkout's current commit.

Run it by itself. Eight hosts start at once, and on a machine that is also running builds or `npm test` they can take longer to answer than the client waits.

Groups run side by side, each with its own host in a temporary home:

| Group | Cases |
| --- | --- |
| `turns` | L01, O16, O18, G03/O05 |
| `requests` | O13/G05, O14, O15 |
| `losses` | G04/L05, X01 |
| `places` | O03, O09, O11 |
| `changes` | G07/X04, O19, O21, O24 |
| `preview` | O12, O22, O23 |
| `panes` | O06, O17 |
| `hosts` | O01/O08, revoked pairing |

Optional: `ORCA_GROUPS="turns hosts"` picks groups, `ORCA_LOGS` keeps logs in a folder, and `ORCA_FRAMES` saves what the glasses showed as PNGs.

Orca won't offer phone pairing on a loopback-only port, so each host listens on every interface of this machine until its group ends. It accepts only paired devices and refuses public addresses.

Each host is stopped through its own process group and the daemon records in its own profile. If a run is killed, look for leftover `fc-orca-*` folders in the temporary directory.

## Helpers

- `wearer.cjs`: a person with four inputs, a voice and a phone. Reads screens from what they draw.
- `phone-page.cjs`: a person at the phone's Orca page.
- `screens.cjs`: paints with the real fonts and fails on anything outside the display.
