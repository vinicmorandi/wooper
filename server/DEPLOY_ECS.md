# Deploy e operação

A stack agora é descrita em Terraform: **[../infra/README.md](../infra/README.md)**
tem a arquitetura, os trade-offs, o custo e como subir do zero.

Este arquivo é o runbook do que se faz *depois* que ela está de pé.

## Como um deploy acontece

Push na `main` → o workflow roda os testes do servidor com cobertura, o build do
cliente, `terraform validate`, e só então:

1. assume a role da AWS via OIDC (não há chave permanente no repositório);
2. builda e publica a imagem no ECR com **duas** tags: `:latest` por
   conveniência e `:<sha do commit>`, que é a que vai para produção;
3. baixa a task definition viva com `describe-task-definition` e troca **apenas
   a imagem** — a forma da task (CPU, env, roles, logs) pertence ao Terraform;
4. atualiza o service e espera a estabilidade.

O `wait-for-service-stability` é o que transforma um deploy quebrado em job
vermelho. Sem ele o CI ficaria verde enquanto o circuit breaker do ECS reverte
a versão nova por trás.

## Rollback

A task definition sempre aponta para `:<sha do commit>`, nunca para `:latest`.
Cada revisão é imutável e voltar não exige rebuild:

```bash
# revisões registradas, da mais nova para a mais antiga
aws ecs list-task-definitions --family-prefix wooper-server-task --sort DESC --max-items 5

# voltar para a revisão N
aws ecs update-service --cluster "$ECS_CLUSTER" --service "$ECS_SERVICE" \
  --task-definition wooper-server-task:<N>
```

Com `:latest` isso não funcionava: várias revisões apontavam para a mesma tag
mutável, e um `--force-new-deployment` podia puxar de volta justamente a imagem
quebrada.

## Verificar se está saudável

```bash
curl https://<server_url>/healthz
```

Responde `200` com o estado real do processo — quantidade de Pokémon carregados,
partidas ativas, conexões, tamanho da fila — e `503` enquanto estiver desligando,
para o ALB tirar a task de rotação antes do processo sair. É o mesmo endpoint que
o ALB e o `HEALTHCHECK` do Dockerfile consultam.

`/metrics` expõe as mesmas métricas no formato Prometheus. Defina `METRICS_TOKEN`
para exigir `Authorization: Bearer <token>`.

## Investigar um problema

Todo log é uma linha JSON, e tudo que acontece numa partida sai carimbado com
`matchId`. No CloudWatch Logs Insights:

```
fields @timestamp, msg, matchId, err.message
| filter level = "error"
| sort @timestamp desc
```

Para acompanhar uma partida específica do começo ao fim:

```
fields @timestamp, msg, turns, winner
| filter matchId = "m42"
| sort @timestamp asc
```

`LOG_LEVEL=debug` acrescenta, entre outras coisas, a lista de ações que *eram*
legais toda vez que o servidor recusa uma ação — sem isso, investigar uma recusa
exige reproduzir o estado da partida na mão.

## Alarmes

Quatro, todos indo para o tópico SNS criado pelo Terraform:

| Alarme | Dispara quando |
|---|---|
| `wooper-sem-task-rodando` | nenhuma task saudável por 2 minutos — o jogo está fora do ar |
| `wooper-alvo-nao-saudavel` | o ALB está reprovando o healthcheck |
| `wooper-cpu-alta` | CPU acima de 80% por 10 minutos |
| `wooper-partidas-abortadas` | mais de 5 partidas encerradas por erro em 5 minutos |

Defina `alarm_email` no `terraform.tfvars` para recebê-los por e-mail.

## Variáveis de ambiente

| Variável | Padrão | Para quê |
|---|---|---|
| `PORT` | `3001` | porta do processo |
| `CLIENT_ORIGIN` | `*` | origens aceitas no CORS, separadas por vírgula |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent` |
| `LOG_FORMAT` | — | `json` força JSON fora de produção |
| `METRICS_TOKEN` | — | exige bearer no `/metrics` |
| `METRICS_FLUSH_MS` | `60000` | intervalo de publicação no CloudWatch |
| `MAX_SOCKETS_PER_IP` | `20` | teto de conexões simultâneas por IP |
| `MAX_TOTAL_SOCKETS` | `2000` | teto de conexões no processo |
| `MAX_ACTIVE_MATCHES` | `500` | teto de partidas simultâneas |
| `RATE_LIMIT_LOBBY_MAX` | `5` | eventos de lobby por IP na janela |
| `RATE_LIMIT_ACTION_MAX` | `120` | ações por IP na janela |

Os quatro últimos existem configuráveis por causa do teste de carga: ele sai
todo de um IP só, e com os valores de produção mediria o rate limiter em vez do
servidor. Ver [test/load/README.md](test/load/README.md).

## Notas de container

- `node` é PID 1 (`CMD ["node", "index.js"]`). Com `npm start` o sinal morria no
  npm e todo deploy virava SIGKILL, derrubando os WebSockets sem aviso.
- `stopTimeout: 30` dá tempo do handler de `SIGTERM` avisar os sockets
  (`server-restarting`), publicar o último lote de métricas e sair com código 0.
- Roda como usuário `node`, com `readonlyRootFilesystem`. O processo não escreve
  em disco; se um dia precisar, monte um `tmpfs` em vez de reabrir o filesystem.
- Sem `taskRoleArn`: o container não chama nenhuma API da AWS. As métricas vão
  para o CloudWatch pelo próprio stdout, em formato EMF — sem agente, sem
  sidecar, sem credencial.
