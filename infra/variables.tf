variable "aws_region" {
  description = "Regiao onde a stack inteira sobe."
  type        = string
  default     = "us-east-1"
}

variable "project_name" {
  description = "Prefixo de nome para todos os recursos."
  type        = string
  default     = "wooper"
}

variable "github_repository" {
  description = "owner/repo que pode assumir a role de deploy via OIDC."
  type        = string

  validation {
    condition     = can(regex("^[^/]+/[^/]+$", var.github_repository))
    error_message = "Use o formato owner/repo, por exemplo vinicmorandi/wooper."
  }
}

variable "github_deploy_ref" {
  description = "Ref do git autorizada a deployar. Nao use '*': isso deixaria qualquer branch ou PR assumir a role."
  type        = string
  default     = "refs/heads/main"
}

variable "client_origin" {
  description = "Origens aceitas pelo CORS do servidor, separadas por virgula."
  type        = string
  default     = "https://wooper-demo.vercel.app"
}

variable "container_port" {
  description = "Porta que o processo Node escuta dentro do container."
  type        = number
  default     = 3001
}

variable "desired_count" {
  description = <<-EOT
    Numero de tasks do service. O estado das partidas vive em memoria, entao
    subir isso para 2+ hoje espalha as partidas por processos que nao se
    enxergam: quem reconecta pode cair na task errada. So aumente depois de
    mover o estado para Redis (ver infra/README.md).
  EOT
  type        = number
  default     = 1

  validation {
    condition     = var.desired_count >= 1
    error_message = "O service precisa de pelo menos uma task."
  }
}

variable "use_fargate_spot" {
  description = <<-EOT
    Roda em FARGATE_SPOT (~70% mais barato). Viavel aqui porque o servidor ja
    trata SIGTERM: avisa os sockets com 'server-restarting' e sai em ate 30s.
    Desligue se quiser capacidade garantida.
  EOT
  type        = bool
  default     = true
}

variable "task_cpu" {
  description = "Unidades de CPU da task (512 = 0.5 vCPU)."
  type        = number
  default     = 512
}

variable "task_memory" {
  description = "Memoria da task em MiB."
  type        = number
  default     = 1024
}

variable "log_retention_days" {
  description = "Retencao dos logs no CloudWatch. Log de portfolio nao precisa viver para sempre."
  type        = number
  default     = 7
}

variable "image_tag" {
  description = "Tag inicial da imagem. O deploy do CI passa a usar o SHA do commit."
  type        = string
  default     = "latest"
}

variable "alarm_email" {
  description = "E-mail que recebe os alarmes. Vazio desliga as notificacoes (os alarmes continuam existindo)."
  type        = string
  default     = ""
}
