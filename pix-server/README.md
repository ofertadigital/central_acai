# Central do Açaí — servidor do Pix

Este é o servidor que gera o Pix de verdade no site da Central do Açaí.
Ele guarda a chave secreta da Sigilo Pay em segurança: a chave **nunca**
fica no site (navegador), só aqui no servidor.

Enquanto este servidor não estiver no ar, o site mostra
"Pix indisponível" no checkout. Depois do deploy, o QR code e o
copia-e-cola passam a funcionar.

## O que tem aqui

- `src/worker.js` — o servidor (Cloudflare Worker, sem dependências)
  - `POST /pix/charge` — cria a cobrança Pix (o valor é recalculado no
    servidor a partir dos produtos; valor adulterado é recusado)
  - `GET /pix/status?id=...` — consulta se o Pix já foi pago
  - `POST /pix/webhook` — recebe o aviso de pagamento da Sigilo Pay
- `wrangler.toml` — configuração do deploy (sem segredos)
- `.dev.vars.example` — só os nomes das variáveis, para teste local
- `test/` — testes locais com Sigilo Pay simulada (mock)

## Passo a passo para publicar (grátis)

### 1. Criar conta no Cloudflare

1. Acesse <https://dash.cloudflare.com/sign-up> e crie a conta grátis.
2. Confirme o e-mail.

### 2. Instalar a ferramenta e fazer login

No computador, dentro desta pasta:

```bash
npm install -g wrangler
wrangler login
```

O `wrangler login` abre o navegador para autorizar.

### 3. Ajustar o endereço do site (CORS)

No arquivo `wrangler.toml`, troque `ALLOWED_ORIGIN` pelo endereço
público exato do site da Central do Açaí (com `https://`, sem barra
no final). É isso que impede outros sites de usarem seu servidor.

### 4. Colar as chaves como secrets (nunca no código nem no chat)

Rode um comando de cada vez. Cada um pede para colar o valor no
terminal — cole direto da Sigilo Pay (painel → Integrações → API):

```bash
wrangler secret put SIGILOPAY_PUBLIC_KEY
wrangler secret put SIGILOPAY_SECRET_KEY
wrangler secret put SIGILOPAY_WEBHOOK_TOKEN
```

- `SIGILOPAY_PUBLIC_KEY` e `SIGILOPAY_SECRET_KEY`: as credenciais da
  API geradas no painel da Sigilo Pay. A secreta aparece uma vez só —
  guarde em local seguro.
- `SIGILOPAY_WEBHOOK_TOKEN`: o token do webhook mostrado no painel da
  Sigilo Pay.

⚠️ Nunca cole a chave secreta em código, arquivo, print ou conversa.
Ela só vai nesses comandos de secret (ou no painel do Cloudflare:
Workers & Pages → seu worker → Settings → Variables and Secrets).

### 5. Deploy

```bash
wrangler deploy
```

No final aparece a URL do servidor, algo como:

```text
https://central-do-acai-pix.SEUUSUARIO.workers.dev
```

### 6. Ligar o webhook (recomendado)

1. No `wrangler.toml`, descomente `PUBLIC_BASE_URL` e coloque a URL
   do passo 5 (sem barra no final).
2. Rode `wrangler deploy` de novo.

Assim cada cobrança já nasce com o aviso automático de pagamento
apontando para `SUA-URL/pix/webhook`.

### 7. Me passar a URL

Me mande a URL final do worker (a do passo 5). Com ela eu preencho o
`PIX_API_URL` no site, ativo o campo de CPF e o QR code no checkout,
e a gente testa uma compra de verdade de valor baixo.

## Testes locais

```bash
npm test
```

Roda os testes com a Sigilo Pay simulada — sem rede e sem chaves
reais. Para testar o servidor localmente de verdade, copie
`.dev.vars.example` para `.dev.vars`, preencha e rode `wrangler dev`.
O arquivo `.dev.vars` nunca deve ser compartilhado nem enviado ao git.

## Segurança (resumo)

- Chave secreta só em secret do Cloudflare, nunca no navegador.
- Valor da cobrança recalculado no servidor; divergência é recusada.
- CPF/CNPJ do cliente é exigido pela Sigilo Pay e só trafega entre o
  navegador, este servidor e a Sigilo Pay — não é guardado aqui.
- Erros devolvidos ao site são genéricos, sem dados do cliente.
- Consulta de status tem cache de 5 segundos para não gerar bloqueio
  (429) na Sigilo Pay.
