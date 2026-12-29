# Wooper

[![CI/CD](https://github.com/vinicmorandi/wooper/actions/workflows/deploy-ecs.yml/badge.svg)](https://github.com/vinicmorandi/wooper/actions/workflows/deploy-ecs.yml)

Real-time 1v1 Pokémon battle simulator. Build a team out of any of the 1000+
Pokémon, pick 4 moves for each, then fight another player (or a bot if nobody
is online) until someone runs out of Pokémon.

Frontend: https://wooper-demo.vercel.app — the battle server behind it is
Terraform-managed and brought up on demand (see [Cost](#cost) for why). When
it's down, the frontend says so and the bot match runs entirely in your
browser, so the demo is always playable (see [Offline bot](#offline-bot)).

Heads-up for non-Brazilian readers: the game UI and the code comments are in
Brazilian Portuguese. This README is the English entry point.

![Wooper battle demo](client/demo.gif)

## Architecture

```mermaid
flowchart LR
    subgraph browser [Browser]
        C[React + Vite<br/>Vercel]
    end
    subgraph aws [AWS -- Terraform]
        CF[CloudFront<br/>free TLS] --> ALB[ALB<br/>sticky sessions]
        ALB --> T[ECS Fargate Spot<br/>Node + Socket.IO<br/>state in memory]
        T -. stdout EMF .-> CW[CloudWatch<br/>logs + metrics]
        CW --> AL[4 alarms - SNS]
    end
    C -- wss --> CF
    GH[GitHub Actions] -- OIDC --> aws
```

The whole battle state lives on the server (`server/`). The client only sends
intents like `{type: 'move', index: 2}` and renders whatever comes back, so
there's no way to cheat by messing with the frontend. The battle engine itself
(`server/src/engine.js`) is pure functions with an injectable RNG, which makes
it easy to unit test.

## The anti-cheat claim is executable

`npm test` runs 135 tests. The interesting ones are named after the attack they
perform, from the point of view of a hostile client:

- [`anticheat.test.js`](server/test/anticheat.test.js) — sending a Pokémon that
  doesn't exist, a move the Pokémon never learns, a 7th team slot, a move index
  out of range, acting during a switch phase you didn't trigger, reading the
  opponent's bench out of the packets, hijacking someone else's match.
- [`handlers.test.js`](server/test/handlers.test.js) — a malformed payload can't
  take the process down, and one connection can't spawn more than one match.
- [`limits.test.js`](server/test/limits.test.js) — opening a second connection
  doesn't buy you a second rate-limit quota, and the per-IP connection cap holds.
- [`match.test.js`](server/test/match.test.js) — turn timeouts, disconnects,
  the reconnect grace window, and an engine exception killing one match instead
  of the process.

Coverage is enforced in CI at 90% statements (currently 93%), so the claim can't
quietly rot.

## Game rules worth knowing

- No database. Matches live in memory, nobody creates an account.
- The full Pokédex (base stats, types, learnable damaging moves) is a static
  JSON generated once from [PokéAPI](https://pokeapi.co) by
  `server/scripts/fetch-pokedex.js`. The game never calls external APIs at
  runtime.
- Teams are validated server-side: every Pokémon has to exist and actually
  learn the moves you picked for it.
- Turn timeout: if you don't act in 30s the server picks a random legal move.
- Disconnected? You have 30s to come back before your opponent wins.
- The bot plays a random team and always goes for the highest expected damage
  (power × accuracy × effectiveness × STAB).
- Each player only ever receives the opponent's active Pokémon and how many
  are left alive. The rest of the enemy team never leaves the server.

Sound effects are synthesized with the Web Audio API, cries come from PokéAPI,
and battle music plays through a hidden YouTube embed (there's a mute button).

### Offline bot

The server only runs when I bring it up for a demo, and a portfolio link that
opens on "server unavailable" is a dead link. So when the socket can't connect,
"Jogar contra o Bot" plays the match locally: `client/src/offline/` holds ESM
copies of the engine and the bot plus the same frozen Pokédex, loaded as a
separate chunk only in that case. Online play, rooms and the queue still need
the server, which stays the authority there.

Two copies of a rules engine drift, so `client/test/offline.test.js` plays 40
seeded matches through both the server's engine and the browser's and asserts
the exact same events and final state, and checks that the local match speaks
the same socket protocol the UI expects. It runs in CI before the client build.

## Trade-offs I actually made

Every one of these is a decision with a cost, not an oversight.

**No database.** Matches are ephemeral and nobody has an account, so persistence
would buy nothing. The cost is that a deploy kills live matches — mitigated by a
`SIGTERM` handler that warns clients (`server-restarting`) and drains in under
30s, instead of the SIGKILL that `npm start` as PID 1 used to cause.

**One task, state in memory.** Horizontal scaling would need the Socket.IO Redis
adapter and the match registry moved out of process. Until then `desired_count`
is pinned to 1 and the load test exists to find out *when* that actually starts
to hurt.

**Default VPC, public subnets.** Private subnets would need a NAT Gateway to
pull from ECR — about US$ 32/month, more than the rest of the stack combined.
The task stores nothing and only accepts traffic from the ALB's security group,
so the effective isolation is the same for free.

**Fargate Spot.** ~70% cheaper, and viable precisely because the SIGTERM path
above already works: a Spot interruption shows up as an in-game notice rather
than a dropped connection.

**CloudFront in front of the ALB.** Not for caching — the responses are
WebSocket upgrades. It's there because the frontend is HTTPS, so the browser
demands `wss://`, and an ALB can only do TLS with an ACM certificate, which
needs a domain. CloudFront gives free TLS on `*.cloudfront.net`.

## Infrastructure

Everything the server runs on is in [`infra/`](infra/README.md) as Terraform:
ECR with a lifecycle policy, the ECS cluster and service, ALB, CloudFront, IAM,
CloudWatch alarms and a dashboard. `terraform apply` brings the whole thing up
in about five minutes.

GitHub Actions authenticates with **OIDC** — it assumes a role scoped to this
repository and the `main` ref, and receives short-lived credentials. There is no
`AWS_SECRET_ACCESS_KEY` stored anywhere.

### Cost

Roughly US$ 22/month running 24/7 with Spot, most of it the ALB. For a portfolio
project that doesn't need to stay up permanently, which is the point of having
it in Terraform: `terraform destroy` when idle, `terraform apply` to demo it.

## Observability

- **Structured logs.** One JSON line per event; everything inside a match is
  tagged with `matchId`, so Logs Insights can reconstruct a whole match.
- **Metrics without an agent.** The server prints CloudWatch
  [EMF](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Embedded_Metric_Format.html)
  to stdout and CloudWatch turns it into metrics — no sidecar, no API calls, no
  task role. The same registry is exposed at `/metrics` in Prometheus format.
- **Real health checks.** `/healthz` reports actual readiness and returns 503
  while draining, so the ALB pulls the task out before the process exits.
- **Four alarms** on SNS: no running task, unhealthy target, sustained CPU, and
  a burst of matches aborted by server errors.

## Load testing

[`server/test/load/battle.js`](server/test/load/battle.js) is a k6 script that
speaks the Engine.IO protocol by hand, plays full matches against the bot, and
measures the latency between sending an action and seeing the turn resolve.

It ramps 25 → 100 → 250 VUs, because the useful answer isn't "it handles N",
it's where the p95 curve breaks. The suspected bottleneck is written down in
[test/load/README.md](server/test/load/README.md) along with how to tell it
apart from network latency, using the `TurnResolveMs` metric the server already
publishes.

Writing it surfaced a real bug: the per-IP action rate limit was 30/minute, but
a single bot match legitimately spends ~27 actions in a few seconds, so a player
starting a second match got silently throttled and the game appeared frozen
until the 30s turn timer fired. There's a regression test for it now.

## Running locally

```bash
npm run install:all   # installs server/ and client/
npm run server        # server on http://localhost:3001
npm run client        # frontend on http://localhost:3000 (separate terminal)
npm test              # the server suite
npm --prefix client test   # offline engine parity + local match
```

Open two tabs on `localhost:3000` to play against yourself (player tokens are
per-tab), or just hit "Jogar contra o Bot".

## Deploy

- **Client:** Vercel, root `client/`, build `npm run build`, output `dist/`, with
  `VITE_SERVER_URL` pointing at the server URL that `terraform output server_url`
  prints. The offline bot imports `server/data/pokedex.json`, so the Vercel
  project needs "Include files outside the root directory" turned on.
- **Server:** AWS ECS Fargate, described in [`infra/`](infra/README.md) and
  deployed by [the workflow](.github/workflows/deploy-ecs.yml). Day-two
  operations — rollback, log queries, env vars — are in
  [server/DEPLOY_ECS.md](server/DEPLOY_ECS.md).

## Credits

Fan project, not affiliated with Nintendo, Game Freak or The Pokémon Company.
Pokémon data and sprites from [PokéAPI](https://pokeapi.co).

---

<div align='center'><img src='https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/194.png' align='center'></img></div>
<div align='center'><i>wooper</i></div>
