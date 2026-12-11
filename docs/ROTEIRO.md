# Roteiro: rodar, testar e colocar no ar

São 6 fases, nesta ordem. Cada fase tem um **critério de OK**: só passe para a próxima quando ele estiver cumprido.
As fases 1 a 4 rodam na sua máquina. A 5 é a VM (Magalu Cloud). A 6 é a liberação para a turma.

| Fase | O que valida | Custo | Tempo |
|---|---|---|---|
| 1. Local + simulador | Regras do bot | zero | 10 min |
| 2. Mercado Pago (teste) | Criação do Pix na API real | zero | 20 min |
| 3. Webhook do MP | Assinatura e rota pública | zero | 20 min |
| 4. Pix real de R$ 1,00 | Baixa automática de ponta a ponta | R$ 1 + tarifa | 15 min |
| 5. Evolution (WhatsApp) | Payload real, grupo, envio | chip | 40 min |
| 6. Produção | Tudo junto, na VM | VM | 1 h |

---

## Pré-requisitos
- Node **22.13+** (`node -v`). O projeto usa `node:sqlite`, que não existe em versões anteriores.
- Docker + Docker Compose (fases 5 e 6).
- `cloudflared` ou `ngrok` (fase 3), para expor a máquina com HTTPS.
- Um **chip novo** para o bot, já com WhatsApp ativado num celular, e usado alguns dias como pessoa normal antes de conectar.
- Conta Mercado Pago com acesso a *Suas integrações* (mercadopago.com.br/developers).

---

## Fase 1: rodar local com o simulador
```bash
unzip turma-bot.zip && cd turma-bot
cp .env.example .env          # pode deixar como está nesta fase (PIX_PROVIDER=mock)
npm install
npm test                      # esperado: 25 pass, 0 fail
npm run dev                   # abre em http://localhost:3000/sim
```
> `npm run dev` e `npm start` já carregam o `.env` da pasta (se existir).

No simulador, nesta ordem:
1. "Você (admin)": `!jogo Quinta 20h limite 3 valor 25`
2. João, Maria e Pedro mandam `vou`. Ana manda `vou`. **Esperado:** Ana na espera (#1).
3. Maria manda `não vou`. **Esperado:** Ana promovida.
4. Admin: `!cobrar`. **Esperado:** Pix no card "Privados do bot", um por avulso.
5. Admin: `!agendar qui 18:00 lembrar`. No card Agendador, escolha uma quinta 18:00 e rode. **Esperado:** lembrete com vagas.

**OK quando:** os 5 passos se comportam como descrito.

---

## Fase 2: Mercado Pago com credenciais de teste
1. *Suas integrações* → **Criar aplicação** → pagamentos online / Checkout API (Checkout Transparente).
2. Em **Credenciais de teste**, copie o *Access Token* (começa com `TEST-`).
3. No `.env`:
   ```
   PIX_PROVIDER=mercadopago
   MP_ACCESS_TOKEN=TEST-...
   MP_WEBHOOK_SECRET=qualquer-coisa-por-enquanto
   MP_PAYER_EMAIL=pagador@seudominio.com.br
   PUBLIC_URL=https://exemplo.invalid      # trocado na fase 3
   ```
4. Rode o servidor e, no simulador, repita `!jogo ... valor 1` → alguém `vou` → `!cobrar`.

**Esperado:** a DM no simulador traz um código que começa com `000201` (é um Pix "copia e cola" de verdade, do ambiente de teste).
Se der erro, o log do servidor mostra `Mercado Pago 4xx: <mensagem>`. Causas comuns: aplicação criada sem o produto de pagamentos, ou chave Pix não cadastrada na conta.

**OK quando:** a cobrança gera código `000201...` sem erro.

> No ambiente de teste o Pix **não pode ser pago**: o pagamento fica `pending` para sempre. A baixa real só é validada na fase 4.

---

## Fase 3: webhook público com HTTPS
1. Em outro terminal: `cloudflared tunnel --url http://localhost:3000` (ou `ngrok http 3000`). Copie a URL `https://....trycloudflare.com`.
2. `.env`: `PUBLIC_URL=https://....trycloudflare.com` (sem barra no fim). Reinicie o bot.
3. No painel do MP → sua aplicação → **Webhooks** → URL `https://..../webhook/mercadopago`, evento **Pagamentos**. Salve.
4. Copie a **assinatura secreta** gerada → `MP_WEBHOOK_SECRET`. Reinicie o bot.
5. No mesmo painel, use **Simular notificação**.

**Esperado no log do bot:** a requisição em `/webhook/mercadopago` com status **200**.
Se vier **401**, a assinatura secreta do `.env` não é a mesma do painel.
(O pagamento simulado não existe, então o bot não dá baixa. Isso é o comportamento certo.)

**OK quando:** a notificação simulada chega com 200.

> ⚠️ O túnel expõe **todas** as rotas, inclusive `/sim`. Feche o túnel quando terminar.

---

## Fase 4: Pix real de R$ 1,00
1. Troque para as **credenciais de produção** (`MP_ACCESS_TOKEN=APP_USR-...`) e configure o webhook de **produção** com a mesma URL do túnel. A assinatura secreta pode ser outra: atualize `MP_WEBHOOK_SECRET`.
2. Simulador: `!jogo Teste valor 1` → `vou` → `!cobrar`.
3. Copie o código Pix da DM e pague **de outra conta bancária** (pagar Pix para a mesma conta Mercado Pago que recebe pode ser recusado).
4. Aguarde alguns segundos.

**Esperado:**
- Log: webhook 200.
- `!devendo` no simulador: ninguém devendo.
- `!caixa`: entrada de R$ 1,00.
- No painel do MP: pagamento aprovado com *referência externa* = id da cobrança.

Teste extra (idempotência): no painel do MP, reenvie a mesma notificação. O caixa deve continuar em R$ 1,00.

Teste extra (cancelamento): `!jogo Teste2 valor 1` → `vou` → `!cobrar` → `!cancelar`. No painel do MP o pagamento deve aparecer **cancelado**, e o código Pix não deve mais aceitar pagamento.

**OK quando:** a baixa foi automática, o caixa não duplicou e o cancelamento apareceu no MP.

> Anote o prazo de expiração do Pix que aparece no pagamento do MP. Ajuste `PIX_TTL_HOURS` para um pouco **menos** que esse prazo.

---

## Fase 5: Evolution API (WhatsApp) local
1. No `.env`, defina `EVOLUTION_APIKEY`, `WEBHOOK_TOKEN`, `PG_PASSWORD`, `EVOLUTION_INSTANCE=turma`, `LOG_WEBHOOK=true` e **deixe `GROUP_JID` vazio**.
2. Confira na documentação da Evolution o nome e a versão atuais da imagem. Se mudou, defina `EVOLUTION_IMAGE=...` no `.env`.
3. Suba: `docker compose -f docker-compose.dev.yml --env-file .env up -d`. Rode o bot (`npm run dev` com o `.env`).
4. Crie a instância e pegue o QR code (endpoints da Evolution v2; confira na doc da sua versão):
   ```bash
   source .env
   curl -X POST localhost:8080/instance/create -H "apikey: $EVOLUTION_APIKEY" -H 'content-type: application/json' \
     -d '{"instanceName":"turma","integration":"WHATSAPP-BAILEYS","qrcode":true}'
   curl localhost:8080/instance/connect/turma -H "apikey: $EVOLUTION_APIKEY"   # devolve o QR (base64) / pairing code
   ```
   Também dá para abrir o *manager* da Evolution no navegador (`http://localhost:8080/manager`) e escanear por lá.
5. No celular do **chip do bot**: WhatsApp → Aparelhos conectados → Conectar → escaneie.
6. Crie um **grupo de teste** só com você, o chip do bot e um amigo. Não use o grupo da turma ainda.
7. Mande `oi` no grupo. No log do bot aparece `payload Evolution`. Confira:
   - `data.key.remoteJid` termina em `@g.us` → esse é o **`GROUP_JID`**;
   - `data.key.participant` traz o **telefone** de quem mandou (`5511...@s.whatsapp.net`).
     Se vier `...@lid`, procure o campo com o número no mesmo payload (ex.: `participantAlt`, `senderPn`) e ajuste `parseEvolution()` em `src/whatsapp.ts`.
8. Coloque o `GROUP_JID` no `.env`, desligue `LOG_WEBHOOK` e reinicie o bot.
9. Seu telefone (com DDI 55 + DDD, só dígitos, igual ao que aparece em `participant`) deve estar em `ADMIN_PHONES`.
10. No grupo de teste: `!jogo Teste limite 2`, `vou` (você e o amigo), `!lista`, `!cobrar` (com `valor` e `PIX_PROVIDER=mock` para não gerar Pix real).

**Esperado:** o bot responde no grupo com 1 a 3 s de pausa, e o Pix chega no **privado** do amigo.
Se o bot não responder: veja se o webhook chega no log; confira `GROUP_JID`, `WEBHOOK_TOKEN` e se `host.docker.internal` resolve (Linux precisa do `extra_hosts`, já no compose).

**OK quando:** comandos e DMs funcionam no grupo de teste, e seu número é reconhecido como admin.

---

## Fase 6: produção (Magalu Cloud)
1. **VM:** Ubuntu LTS, 2 GB de RAM, 20–40 GB de disco, IP público. Libere as portas 22, 80 e 443 (e só elas).
2. **DNS:** crie `turma.seudominio.com.br` → IP da VM.
3. **Docker:**
   ```bash
   curl -fsSL https://get.docker.com | sh
   sudo usermod -aG docker $USER   # saia e entre de novo
   ```
4. **Projeto:** envie o código (`scp turma-bot.zip` ou `git clone`) e crie o `.env` de produção:
   `PIX_PROVIDER=mercadopago`, credenciais de **produção**, `PUBLIC_URL=https://turma.seudominio.com.br`, `DOMAIN=turma.seudominio.com.br`,
   `GROUP_JID` do **grupo da turma**, senhas e tokens longos (`openssl rand -hex 24`).
5. **Subir:** `docker compose up -d --build`, depois `docker compose logs -f bot` (deve mostrar `Pix: mercadopago`).
6. **WhatsApp:** da sua máquina, abra um túnel `ssh -L 8080:localhost:8080 usuario@IP`, crie a instância e escaneie (como na fase 5). A sessão da fase 5 é local e não vale aqui.
7. **Webhook do MP:** troque a URL de produção para `https://turma.seudominio.com.br/webhook/mercadopago`. Teste com **Simular notificação** (200 no log).
8. **Backup diário** do banco (crontab da VM):
   ```bash
   0 4 * * * docker run --rm -v turma-bot_botdata:/data -v $HOME/backups:/b alpine sh -c 'cp /data/turma.db /b/turma-$(date +\%F).db'
   ```
   (Confira o nome do volume com `docker volume ls`. Copie os backups para fora da VM de vez em quando.)
9. Adicione o chip do bot ao **grupo da turma**, cadastre todo mundo com `!membro ...` e marque os mensalistas.
10. Repita o Pix de R$ 1,00 da fase 4, agora em produção, antes de cobrar a turma.

---

## Checklist de liberação
- [ ] 32 testes passando
- [ ] Pix de R$ 1,00 baixou sozinho **em produção**, sem duplicar
- [ ] `!cancelar` cancelou o Pix no painel do MP
- [ ] `PIX_TTL_HOURS` menor que a validade real do Pix no MP
- [ ] `GROUP_JID` preenchido (o bot ignora outros grupos)
- [ ] `ADMIN_PHONES` com o seu número no formato que aparece no payload
- [ ] `LOG_WEBHOOK` desligado, `SIM_ENABLED=false`
- [ ] Só as portas 22/80/443 abertas; a Evolution acessível só por túnel SSH
- [ ] Backup diário rodando e testado (restaure uma vez para ver se abre)
- [ ] Turma avisada: o número novo é o bot, os comandos estão em `!ajuda`, cobranças chegam no privado

## Se o número for banido
1. Os dados estão no volume `botdata`: nada se perde.
2. Novo chip → nova instância na Evolution → escanear QR.
3. Adicionar o chip novo ao grupo. O `GROUP_JID` continua o mesmo.
