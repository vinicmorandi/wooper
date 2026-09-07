# Infraestrutura

A stack inteira do servidor do Wooper descrita em Terraform. Antes disso ela
existia só como uma sequência de comandos `aws` num arquivo de texto — e a
prova de que isso não funciona é que a documentação já tinha divergido da
realidade: o `DEPLOY_ECS.md` descrevia ECS e ECR, mas o CloudFront que estava
de fato em produção não aparecia em lugar nenhum.

## O que sobe

```
Vercel (front, HTTPS)
   │
   │  wss://
   ▼
CloudFront ──────► ALB ──────► ECS Fargate (1 task)
 TLS grátis em      HTTP:80     Node + Socket.IO
 *.cloudfront.net   sticky      estado em memória
                                       │
                                       ▼
                              CloudWatch Logs + métricas
                                       │
                                       ▼
                                 SNS ──► e-mail
```

| Recurso | Por quê |
|---|---|
| CloudFront | O front é HTTPS, então o browser exige `wss://`. Um ALB só faz TLS com certificado ACM, que exige domínio próprio. O CloudFront dá TLS de graça em `*.cloudfront.net`. |
| ALB | Origem estável para o CloudFront (o IP público da task muda a cada deploy) e afinidade de sessão para quando houver mais de uma task. |
| ECS Fargate | Sem servidor para administrar. Roda em `FARGATE_SPOT` por padrão. |
| ECR | Registro das imagens, com política que expira tudo além das 10 últimas. |
| CloudWatch | Logs, métricas da aplicação, 4 alarmes e um dashboard. |
| IAM + OIDC | O GitHub Actions assume uma role temporária em vez de guardar chave permanente. |

## Decisões e o que elas custam

**VPC default com subnets públicas.** Uma VPC própria com subnets privadas
exigiria NAT Gateway para a task puxar imagem do ECR, e NAT custa ~US$ 32/mês —
mais que toda a stack somada. Como a task não guarda dado nenhum e o security
group só aceita tráfego vindo do ALB, o isolamento efetivo é o mesmo por US$ 0.

**Fargate Spot.** Corta ~70% do custo da task. É viável aqui porque o servidor
já trata `SIGTERM`: avisa os clientes com `server-restarting` e sai em até 30s.
Uma interrupção do Spot vira um aviso na tela, não uma queda seca. Desligue com
`use_fargate_spot = false` se quiser capacidade garantida.

**`desired_count = 1`.** O estado das partidas vive em memória. Subir para 2
hoje espalharia as partidas por processos que não se enxergam — quem reconecta
cairia na task errada. A afinidade de sessão no target group e o adaptador
Redis do Socket.IO são os pré-requisitos para mudar isso.

**`deployment_minimum_healthy_percent = 0`.** Com uma task só, o deploy derruba
antes de subir: alguns segundos fora do ar a cada push. É o preço de não pagar
duas tasks. O circuit breaker está ligado, então imagem que não passa no
healthcheck volta sozinha.

**Backend local do state.** É um projeto com um operador só. Em time isso vira
S3 + DynamoDB para lock; trocar o bloco `backend` em `versions.tf` é a única
mudança necessária.

## Custo

Rodando 24/7 em `us-east-1`, com Spot:

| Item | ~US$/mês |
|---|---|
| ALB | 16,20 |
| Fargate Spot (0,5 vCPU / 1 GB) | 5,50 |
| CloudFront, ECR, Logs, SNS | dentro do free tier |
| **Total** | **~22** |

Sem Spot, a task passa de 5,50 para ~18,00.

Para um portfólio isso não precisa ficar de pé o mês inteiro. É justamente o
que o Terraform resolve: `terraform destroy` derruba tudo, `terraform apply`
sobe de novo em ~5 minutos (o grosso é a distribuição do CloudFront), e o
`server_url` sai igual ao anterior se você não destruir a distribuição.

## Como usar

```bash
cd infra
cp terraform.tfvars.example terraform.tfvars   # ajuste github_repository
terraform init
terraform apply
```

No fim, o `terraform output github_secrets` imprime exatamente os secrets que
o workflow espera. Cadastre-os em *Settings → Secrets and variables → Actions*:

| Secret | De onde vem |
|---|---|
| `AWS_DEPLOY_ROLE_ARN` | `terraform output deploy_role_arn` |
| `AWS_REGION` | a região que você escolheu |
| `AWS_ACCOUNT_ID` | `terraform output github_secrets` |
| `ECR_REPOSITORY` | `terraform output ecr_repository` |
| `ECS_CLUSTER` | `terraform output ecs_cluster` |
| `ECS_SERVICE` | `terraform output ecs_service` |
| `ECS_TASK_FAMILY` | `terraform output github_secrets` |
| `ECS_CONTAINER_NAME` | `terraform output github_secrets` |

A forma da task definition — CPU, memória, variáveis de ambiente, roles,
destino dos logs — pertence a este módulo. O deploy do CI baixa a revisão viva
com `describe-task-definition` e troca **apenas a imagem**. Antes havia um
`server/ecs-task-def.json` duplicando essa definição no repositório, e qualquer
`apply` que mudasse a task fazia o próximo deploy reverter a mudança sem avisar.

Não existe mais `AWS_ACCESS_KEY_ID` nem `AWS_SECRET_ACCESS_KEY`. Se eles ainda
estiverem cadastrados no repositório, apague — e revogue a chave no IAM.

Por fim, aponte o front para o servidor novo: `terraform output server_url` dá
a URL, que vira a variável de ambiente `VITE_SERVER_URL` no Vercel.

## Ordem de criação na primeira vez

O `apply` cria o repositório ECR vazio, e o ECS tenta subir uma task com a tag
`latest`, que ainda não existe. O service fica com a task em falha até o
primeiro deploy publicar uma imagem — é esperado. Faça um push na `main` (ou
rode o workflow manualmente) logo depois do primeiro `apply`.

## Depois de destruir

`terraform destroy` remove tudo, incluindo as imagens do ECR (`force_delete`).
A única coisa que sobrevive é o provedor OIDC do GitHub, caso outra stack na
mesma conta dependa dele — se for a única, o destroy o remove também.
