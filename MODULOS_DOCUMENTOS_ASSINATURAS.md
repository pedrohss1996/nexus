# Módulos: Documentos, Assinatura Digital e Verificação

Substitui os dois sistemas antigos (`/assinaturas-doc` por grupos e o gov.br),
que foram removidos. Os documentos antigos são convertidos para o módulo novo
automaticamente (ver "Migração do legado").

## Visão geral

- Todo documento assinável é um **PDF** (`assin_pdf`) com **campos de assinatura**
  (`assin_campo`) posicionados em coordenadas normalizadas (0–1) de uma página.
- Cada campo pertence a um **usuário**, a um **grupo** (qualquer membro assina),
  a um **signatário externo** (login com CPF + senha) ou é um **link aberto**
  (qualquer pessoa, com código por e-mail).
- A cada assinatura o PDF é regenerado a partir do original: carimbos visuais
  em todos os campos assinados e, se houver certificado e-CNPJ ativo, **selo
  PAdES**. Cada versão tem o SHA-256 guardado em `assin_hash_pdf`.

## Arquivos

| Arquivo | Papel |
|---|---|
| `services/assinatura/pdfs.js` | Núcleo: criar, campos, assinar, versões, selar, permissões |
| `services/assinatura/modelo.js` | Template (Jodit) → PDF com campos nos marcadores |
| `services/assinatura/externos.js` | Signatários externos e link aberto |
| `services/assinatura/carimbo.js` | Carimbo visual (pdf-lib) |
| `services/assinatura/selo.js` | Validação do .pfx e assinatura PAdES (@signpdf) |
| `services/assinatura/verificacao.js` | Verificação pública e certificados |
| `services/assinatura/legado.js` | Conversão dos documentos antigos |
| `services/assinatura/cripto.js`, `geometria.js`, `email.js` | Apoio |
| `controllers/AssinaturaDigitalController.js` | Páginas internas (`/assinatura-digital`) |
| `controllers/AssinaturaPublicaController.js` | Páginas públicas |
| `routes/assinaturaDocRoutes.js` | Redireciona as URLs antigas `/assinaturas-doc/*` |
| `public/js/assinatura-pdf.mjs` | Visualizador/editor de campos (pdf.js) |
| `migrations/037_assinatura_digital.sql` | Tabelas `assin_*` |

Arquivos em disco: `uploads/assinaturas/<id>/original.pdf` e `assinado.pdf`;
certificados em `uploads/certs` (senha cifrada com AES-256-GCM).

## Rotas

Internas (login): `/assinatura-digital` (lista), `/novo`, `/pendentes`,
`/pdf/:id` (ver, posicionar campos, assinar), `/pdf/:id/arquivo`
(`?baixar=1`, `?original=1`), `/externos`, `/certificado` (admin).

Públicas (com rate limit):

- `/assinar/:token`: signatário externo (CPF + senha).
- `/assinar-aberto/:token`: link aberto (nome, CPF, e-mail e código).
- `/verificar-assinatura[/:codigo]`: verificação por código, hash ou envio do PDF.
  `/verificar/*` redireciona para cá.

## Marcadores em templates

| Marcador | Quem assina |
|---|---|
| `{{ASSINATURA:GRUPO:Nome}}` ou `{{ASSINATURA:Nome}}` | qualquer membro do grupo |
| `{{ASSINATURA:USUARIO:Nome}}` | o usuário |
| `{{ASSINATURA:EXTERNO:Nome}}` | signatário externo cadastrado |
| `{{ASSINATURA:EXTERNO_VAR:var}}` | externo escolhido no formulário |
| `{{ASSINATURA:EXTERNO_ABERTO}}` | link aberto |
| `{{ASSINATURA:<grupoId>}}`, `{{ASSINATURA:U<id>}}` | formatos antigos, ainda aceitos |

Os marcadores viram caixas no PDF. O pdf.js localiza cada caixa e cria nela o
campo. Um template sem marcadores gera um PDF comum, sem assinatura.

## Status

`rascunho` (enquanto há campos externos a configurar) → `pendente` → `finalizado` (selado) ou
`pronto_para_selar` (sem certificado; "Selar agora" sela depois).
Também existem `inativado` e `cancelado`. Para processos, um documento conta
como assinado quando está `finalizado` ou `pronto_para_selar`.

## Variáveis de ambiente

| Variável | Uso |
|---|---|
| `APP_URL` | URL base impressa nos carimbos e links (recomendado) |
| `ASSINATURA_CHAVE` | Chave da cifra da senha do certificado (padrão: derivada de `JWT_SECRET`) |
| `JWT_PUBLIC_SECRET` | Segredo dos tokens públicos (padrão: derivado de `JWT_SECRET`) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `SMTP_SECURE` | E-mail do código do link aberto. Sem eles, o link aberto aparece como indisponível |
| `ASSINATURA_CONVERTER_LEGADO=false` | Desliga a conversão automática do legado |
| `IPINFO_TOKEN` | Opcional. Token do ipinfo.io para localizar cidade/UF pelo IP de quem assina com limite maior (sem ele, usa o acesso sem cadastro, com limite de consultas) |
| `GEOIP_DESLIGADO=true` | Não consulta a localização (o carimbo mostra só o IP) |

Raízes ICP-Brasil opcionais em `assets/icp-brasil/*.pem` para validar a cadeia
do e-CNPJ.

## Migração do legado

20 segundos depois de o servidor subir, `legado.converterTudo()` converte cada
documento de `documentos_gerados` e `assinaturas_documentos` num `assin_pdf`.
Os códigos de verificação antigos (16 hex) continuam válidos. A conversão é
idempotente (`legado_documento_id` é único). Depois, os termos de patrimônio
sem documento são gerados.
