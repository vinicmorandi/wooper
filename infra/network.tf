# Rede: de proposito reaproveita a VPC default em subnets publicas.
#
# Trade-off assumido: uma VPC propria com subnets privadas exigiria NAT Gateway
# para a task puxar imagem do ECR, e NAT custa ~US$ 32/mes - mais caro que todo
# o resto da stack somada. Como a task nao guarda dado nenhum e so aceita
# trafego vindo do ALB (security group abaixo), IP publico + SG fechado entrega
# o mesmo isolamento efetivo por US$ 0.
data "aws_vpc" "default" {
  default = true
}

data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
}

# Faixas de IP do CloudFront, mantidas pela propria AWS.
data "aws_ec2_managed_prefix_list" "cloudfront" {
  name = "com.amazonaws.global.cloudfront.origin-facing"
}

resource "aws_security_group" "alb" {
  name        = "${var.project_name}-alb"
  description = "Entrada do ALB: somente CloudFront"
  vpc_id      = data.aws_vpc.default.id

  tags = { Name = "${var.project_name}-alb" }
}

# O ALB nao aceita a internet inteira: so os IPs do CloudFront. Sem isso
# daria para pular o CDN e falar HTTP puro com o balanceador.
resource "aws_vpc_security_group_ingress_rule" "alb_from_cloudfront" {
  security_group_id = aws_security_group.alb.id
  description       = "HTTP vindo apenas da malha do CloudFront"
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront.id
}

resource "aws_vpc_security_group_egress_rule" "alb_all" {
  security_group_id = aws_security_group.alb.id
  description       = "Saida livre para alcancar as tasks"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_security_group" "task" {
  name        = "${var.project_name}-task"
  description = "Entrada da task: somente o ALB"
  vpc_id      = data.aws_vpc.default.id

  tags = { Name = "${var.project_name}-task" }
}

resource "aws_vpc_security_group_ingress_rule" "task_from_alb" {
  security_group_id            = aws_security_group.task.id
  description                  = "Porta da aplicacao, so a partir do ALB"
  ip_protocol                  = "tcp"
  from_port                    = var.container_port
  to_port                      = var.container_port
  referenced_security_group_id = aws_security_group.alb.id
}

resource "aws_vpc_security_group_egress_rule" "task_all" {
  security_group_id = aws_security_group.task.id
  description       = "Saida para ECR, CloudWatch Logs e afins"
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}
