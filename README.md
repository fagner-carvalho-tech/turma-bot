# Turma Bot — assessor de WhatsApp para a turma de futebol

Bot de grupo: confirmação de presença com fila de espera, cobrança por Pix, mensalidade,
caixa e rateio de compras. Protótipo funcional com simulador do grupo.

## Stack
TypeScript · Node 22 (`node:sqlite`, sem dependência nativa) · Fastify · SQLite · Evolution API (WhatsApp) · Pix via Mercado Pago (ou mock em dev).

> **Passo a passo completo (local → Mercado Pago → WhatsApp → produção): [docs/ROTEIRO.md](docs/ROTEIRO.md)**

## Rodar o protótipo
```bash
npm install
npm run dev          # http://localhost:3000/sim  (simulador do grupo)
npm test             # 32 testes (fluxo do grupo, Mercado Pago com fetch simulado, Pix vencido, agendador)
npm run typecheck
```
No simulador: escolha "Você (admin)" e mande `!jogo Quinta 20h limite 3 valor 25`; depois
troque de usuário e mande `vou`. Para ver a agenda funcionando, use o card "Agendador" do simulador: ele roda os agendamentos "como se" fosse o horário escolhido. O 4º vai para a espera; quando alguém sai, o 1º da espera é promovido.

## Comandos
| Quem | Comando |
|---|---|
| Todos | `!pendencias` (as suas) · `vou` / `não vou` (sem prefixo, só quando há jogo aberto) · `!lista` · `!pix` · `!devendo` · `!caixa` · `!ajuda` · "paguei" (avisa o admin) |
| Admin (agenda) | `!agendar seg 09:00 convocar Quinta 20h limite 14 valor 25` · `!agendar qui 18:00 lembrar` · `!agendar dia 5 10:00 mensalidade valor 80` · `!agendar sex 12:00 devedores` · `!agenda` · `!desagendar <n>` |
| Admin (cancelar) | `!cancelar [motivo]` (cancela o jogo aberto + cobranças pendentes dele, e o Pix no Mercado Pago) · `!pendencias <nome>` (lista com #id) · `!cancelarcobranca #id` (uma) · `!cancelarcobranca <nome>` (todas pendentes da pessoa; alias `!perdoar`) |
| Admin | `!jogo <título> limite 14 valor 25` · `!fechar` · `!cobrar` (avulsos confirmados) · `!mensalidade valor 80` · `!pagou <nome>` · `!compra <item> <valor>` (rateia entre confirmados) · `!membro <nome> <telefone> mensalista\|avulso` · `!tipo <nome> mensalista\|avulso` |

### Agendador
Dias: `seg…dom` (semanal) ou `dia 1..28` (mensal). Ações: **convocar** (abre o jogo, igual ao `!jogo`), **lembrar** (vagas restantes + quem ainda não respondeu), **mensalidade** (igual ao `!mensalidade`), **devedores** (manda o Pix no privado de cada pendente e resume no grupo). O relógio interno confere a cada minuto no fuso `TZ_BOT`; cada agendamento roda **no máximo 1x por dia** e, se o bot estiver fora do ar na hora marcada, ainda dispara até 2h depois. Lembrete e cobrança ficam em silêncio quando não há nada a dizer (sem jogo aberto / sem devedores).

### Pix vencido
`!pix` e a cobrança de devedores regeneram o código quando ele passou da validade assumida (`PIX_TTL_HOURS`, padrão 24h): a mesma cobrança ganha um Pix novo (`attempt+1`, nova chave de idempotência no Mercado Pago) e o antigo deixa de ser reenviado. Se o provedor estiver fora do ar, o bot avisa em vez de mandar um código morto.

Cobranças e códigos Pix vão por **DM** (ninguém é exposto no grupo). O bot só responde a
comandos, a "vou/não vou" e a "paguei"; o resto do papo do grupo ele ignora.

## Arquitetura
```
WhatsApp ⇄ Evolution API ──webhook──▶ /webhook/evolution ─▶ commands.handle() ─▶ domain.ts ─▶ SQLite
                         ◀──sendText── whatsapp.sendReplies (pausa aleatória 1,2–3s)
Mercado Pago ──webhook──▶ /webhook/mercadopago ─▶ valida x-signature ─▶ GET /v1/payments/{id}
                                                    ─▶ confere status+valor ─▶ markPaid() (idempotente) ─▶ caixa + aviso no grupo
```
- `src/commands.ts` — interpreta mensagens e devolve `Reply[]` (`to: 'group'` ou telefone de DM).
- `src/domain.ts` — regras (RSVP, cobranças, caixa). Sem nada de WhatsApp aqui.
- `src/whatsapp.ts` — único arquivo que conhece a Evolution API (trocar por WAHA/Baileys = mexer só nele).
- `src/pix.ts` — interface `PixProvider` + `MockPix` (dev).
- `src/mercadopago.ts` — `MercadoPagoPix` (cria o Pix), validação do `x-signature` e baixa automática.
- `src/llm.ts` — gancho para IA (não implementado).

## O que NÃO está pronto (próximos passos)
1. **Testar o Mercado Pago de ponta a ponta** com credenciais de teste (ver abaixo): a integração segue a documentação e está coberta por testes com API simulada, mas nunca falou com a API real.
2. **Conferir o payload da Evolution** com uma mensagem real (ver aviso em `whatsapp.ts`; participante pode vir como `@lid`).
3. **IA** em `llm.ts` para frases livres ("@assessor coloca o Pedro como mensalista").
4. Painel web do admin (hoje a administração é pelo próprio grupo).
5. Migrar SQLite → Postgres se a turma crescer (SQL é simples; troca em `db.ts`).

## Mercado Pago (Pix)
1. Em *Suas integrações* (mercadopago.com.br/developers) crie uma aplicação com **Checkout API / pagamentos online**.
2. Copie o **Access Token** → `MP_ACCESS_TOKEN`. Comece pelas credenciais de **teste**.
3. Aba **Webhooks**: URL de produção `https://SEU_DOMINIO/webhook/mercadopago`, evento **Pagamentos**; copie a **assinatura secreta** → `MP_WEBHOOK_SECRET`.
4. `.env`: `PIX_PROVIDER=mercadopago`, `MP_PAYER_EMAIL`, `PUBLIC_URL`, `DOMAIN`.
5. Fluxo: `!cobrar` → o bot cria um pagamento Pix por membro (`external_reference` = id da cobrança, `X-Idempotency-Key` estável) e manda o copia-e-cola no privado → quando o Pix cai, o MP chama o webhook → o bot **busca o pagamento na API do MP** (não confia no corpo da notificação), confere `approved` + valor, dá baixa e avisa no grupo.
6. Segurança: assinatura HMAC-SHA256 validada com comparação em tempo constante; só `/webhook/mercadopago` é exposto (Caddy); a rota de simulação `/webhook/pix` não existe fora do modo mock.

Pontos de atenção: o MP exige e-mail do pagador (usamos um fixo); a validade real do código no Mercado Pago deve bater com `PIX_TTL_HOURS` (se o MP expirar antes do que você configurou, o bot pode reenviar um código já vencido: confirme o prazo na sua conta ou defina `MP_PIX_EXPIRATION_DAYS` e teste); taxas do MP para Pix recebido são suas — confira a tarifa na sua conta.

## Produção (Magalu Cloud ou outra VPS, 2 GB RAM)
1. `cp .env.example .env` e preencha (`GROUP_JID`, tokens, senhas).
2. `docker compose up -d`.
3. Acesse a Evolution por túnel SSH (`ssh -L 8080:localhost:8080 ...`), crie a instância e escaneie o QR code com o **chip dedicado**.
4. Aponte o DNS de `DOMAIN` para a VM e libere as portas 80/443.
5. Adicione o chip ao grupo e descubra o `GROUP_JID` olhando o log do webhook.
6. Backup do volume `botdata` (é o único dado insubstituível).

## Cuidados contra banimento
Chip exclusivo e "aquecido" por alguns dias antes de conectar · só reagir ao grupo da turma (`GROUP_JID`) ·
sem mensagens em massa nem DM para quem não salvou o número · poucas mensagens, com pausa entre elas ·
nunca usar um número pessoal. Mesmo assim o risco existe: use ferramenta não oficial é violação dos termos do WhatsApp.

## Teste de conexão
Alteração de teste feita pelo Claude Code para validar a comunicação com o repositório (pode ser descartada).
