# Teste de carga

Mede o que o jogador sente: o tempo entre mandar uma ação e receber o resultado
do turno (`turn_latency`). Cada VU abre um WebSocket de verdade, fala o
protocolo Engine.IO na mão, joga uma partida inteira contra o bot e sai.

```bash
# alvo local
npm run loadtest

# alvo em produção
k6 run -e SERVER_URL=https://xxxx.cloudfront.net test/load/battle.js
```

## Antes de rodar: solte os limites do alvo

Isto não é detalhe — é a diferença entre medir o servidor e medir o porteiro.

O rate limit e o teto de conexões são **por IP**, e um k6 rodando numa máquina
só sai todo do mesmo IP. Com os valores de produção (5 eventos de lobby por 10s,
20 sockets por IP), 250 VUs viram 20 conexões aceitas e 230 recusadas, e o
relatório mede a eficiência do rate limiter.

Suba o alvo com os limites relaxados:

```bash
MAX_SOCKETS_PER_IP=5000 \
MAX_TOTAL_SOCKETS=10000 \
MAX_ACTIVE_MATCHES=5000 \
RATE_LIMIT_LOBBY_MAX=10000 \
RATE_LIMIT_ACTION_MAX=100000 \
node index.js
```

Se o alvo for produção, ou você gera carga distribuída de vários IPs, ou aceita
que o número medido inclui o rate limit. Um `protocol_errors` alto com
`match_success` baixo quase sempre é isto, não o servidor caindo.

## O que olhar

| Métrica | Lê-se como |
|---|---|
| `turn_latency` | Latência de uma jogada. É o número que importa. |
| `match_setup` | Da conexão até o `match-start`. Inclui validação do time. |
| `match_success` | Fração de partidas que chegaram ao fim. |
| `protocol_errors` | `error-msg`/`no-match` inesperados, ou timeout do socket. |

Os thresholds reprovam a execução em `p95 > 500ms`. Meio segundo é onde um jogo
de turnos começa a parecer travado.

## Onde o gargalo deve aparecer

A suspeita registrada é [`engine.js`](../../src/engine.js), no
`JSON.parse(JSON.stringify(prevState))` que clona o estado a cada turno. Numa
task de 0,5 vCPU segurando centenas de partidas, é o primeiro lugar que satura.

O servidor já publica `TurnResolveMs` (o tempo de `resolveTurn` puro, sem rede)
em `/metrics` e no CloudWatch. Rodar o k6 e comparar as duas curvas separa as
duas hipóteses:

- `turn_latency` sobe e `TurnResolveMs` fica plano → o gargalo é rede, event
  loop ou o balanceador, não o engine.
- as duas sobem juntas → é CPU no `resolveTurn`, e aí vale trocar o deep clone
  por clone estrutural.

Medir antes de otimizar é o ponto do exercício: sem essas duas séries, trocar o
clone seria chute.

## Escala de degraus

O cenário sobe em 25 → 100 → 250 VUs com patamares no meio, em vez de ir direto
ao máximo. O interessante não é o número que "aguenta", é onde a curva de p95
quebra — e isso só aparece com patamares estáveis para comparar.
