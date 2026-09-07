resource "aws_ecr_repository" "server" {
  name                 = "${var.project_name}-server"
  image_tag_mutability = "MUTABLE" # :latest precisa ser regravavel

  image_scanning_configuration {
    scan_on_push = true
  }

  force_delete = true # portfolio: terraform destroy nao pode travar por imagem orfa
}

# Sem isso o repositorio cresce para sempre: um push por commit, cada imagem
# com o Node inteiro dentro.
resource "aws_ecr_lifecycle_policy" "server" {
  repository = aws_ecr_repository.server.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Manter apenas as 10 imagens mais recentes"
        selection = {
          tagStatus   = "any"
          countType   = "imageCountMoreThan"
          countNumber = 10
        }
        action = { type = "expire" }
      }
    ]
  })
}
