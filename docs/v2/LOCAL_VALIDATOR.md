# Tonolith v2 local validator

The validator smoke run deploys a three-instruction `LDI 7`, `OUT`, `HALT`
program to a private TON chain and compares each committed state hash against
the TypeScript emulator. It checks direct external rejection with exit code
`191`, a stale internal advance with exit code `120`, the output commitment,
and successful action processing at the minimum advance value. It reconstructs
transaction cells from the validator's receipt dumps, checks each transaction
hash and logical time, and replays each decoded batch event. It also reads
compute, storage, and action figures from the receipt and counts unique data
cells and bits at deployment and at the final account head. The optional
Fibonacci run extends the smoke check to 97 advances and seven outputs.

## Observed transactions

The original advance from a masterchain wallet completed computation and then
rolled back with action result `37`. Its refund required more than the value
left after execution. The fixed advance skipped one action and committed the
batch event. It used 26,782 gas and paid 1,962,341 nanotons in total fees. The
contract balance rose from 999,929,932 to 1,007,967,591 nanotons after receiving
10,000,000 nanotons.

| Local transaction | Hash |
| --- | --- |
| Advance that rolled back on the earlier build | `1fba29c70e449be7260a505ede12806c71b058dacf40febe6d59c6bc9c5350e8` |
| Advance that skipped the refund and committed | `0d8f79d86a4fceabdef910d7270f954c22501bd10643f05dbada74dc29dd2048` |
| Stale advance with unchanged core state | `c5faf002bac2c05b9ecba0ab63ab2fc509ed6dce7af29ecb0da9f8231417ee` |
| First bounced delivery to an uninitialized peer | `ec2a24388f3d6cf44da316b8c8d09a3686b7d6b3a36a64f8e25785548a1bd061` |
| Bounced retry to the same peer | `8065dffa402b117c22f8676325e439e2d9956867167944f7d3ef79455a62c74e` |

Both bounced deliveries left one pending output and the same architectural
state hash `1c811e1b8068836600da02d49b35e01de4ceb00840dbde3b163ef81e66862631`.

The native Fibonacci run deployed
`0:abc5882c291301fd3d3e164b9bf46c5740af22c591ced5b8f5f0c8fa00281738` in
transaction `4d8ebce5d91d9194b741fd61f5b4e3cd91e30500988169e79b41d564fe0e7822`.
All 97 accepted advances matched the emulator. Decoded receipts produced
`1, 1, 2, 3, 5, 8, 13`. The last advance reached `HALT` with state hash
`8238d6bbcd507f4a3b9cba3b1ad48b2d88fd6ab11f7068b75340a3f0044a9f1f` in
transaction `82acb3c798f55d9a8a8ec9ee2e4107d02ed9be362a1df09ae10d4858cd4c02df`.
The highest accepted compute cost was 32,228 gas. The 97 accepted advances and
one rejected stale advance carried 980,000,000 nanotons and paid a combined
201,308,866 nanotons in contract transaction fees. The balance grew from
999,929,932 nanotons after deployment to 1,778,621,066 nanotons at `HALT`.

The raw-receipt resource rerun reached the same final state in transaction
`8c99ef2f13a6babb33438b8a261517c48946a3b50759cbc68f5063a94bda8ee6`.
The recovered receipts link the deployment, all 97 accepted advances, and the
stale rejection in one 99-transaction history.

| Measurement | Observed locally |
| --- | --- |
| Gas per accepted advance | 26,782–32,228 |
| Peak actions in one advance | 4 |
| Peak outbound message size in one advance | 2,963 bits across 5 cells |
| Data at deployment and final head | 4,851 bits across 20 unique cells at each endpoint |
| Fees for accepted advances | 200,993,780 nanotons |
| Fee for the stale advance | 315,072 nanotons |
| Final contract balance | 1,778,621,080 nanotons |

## Reproduce the run

Use the Linux TON `v2026.11` release archive for your architecture. The runner
uses the archive's `validator-engine`, `lite-client`, `create-state`,
`generate-random-id`, Fift libraries, and genesis template. On a machine that
cannot run AppImages through FUSE, extract each of those four executables with
`--appimage-extract` under `unpacked/<executable>` in the release directory.
[TON v2026.11 release](https://github.com/ton-blockchain/ton/releases/tag/v2026.11)

Build Tonolith and start the validator in its own terminal.

```sh
npm ci
npm run build
acton init --stdlib-only
acton build
python3 scripts/start-local-validator.py --ton-dir /path/to/ton-release
```

Run the smoke check from a second terminal. Add `--fibonacci` to select the
larger program. To repeat a program on the same chain, pass a new 64-digit
hexadecimal value to `--run-salt`. The salt produces a new deployment address.

```sh
node scripts/verify-local-validator.mjs --ton-dir /path/to/ton-release
```

The starter binds to loopback and creates fresh genesis keys in
`build/local-validator`. The verifier reports JSON lines and saves transaction
dumps, reconstructed transaction BOCs, signed local message BOCs, and the
final account data BOC in an ignored directory under that path.
The private chain uses global ID `-217`. The pinned testnet configuration cells
provide VM capabilities, storage prices, gas prices, and forwarding prices for
the local run. [Configuration cells](../../spec/v2/local-validator-config.json)

The raw-receipt smoke run checked the deployment StateInit, replayed
`LDI 7`, `OUT`, and `HALT`, and verified stale exit code `120` in the
transaction cell. It reached `HALT` with state hash
`d34f3ff9f02bc1aa005283e0f77516fe0a8b4ee907312bbcb08c27407b8bf8d8`.
