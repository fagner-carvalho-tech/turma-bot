# Roteiro: rodar, testar e colocar no ar

São 3 fases, nesta ordem. Cada fase tem um **critério de OK**: só passe para a próxima quando ele estiver cumprido.

| Fase | O que valida | Custo | Tempo |
|---|---|---|---|
| 1. Local + simulador | Regras do bot e leitura de comprovante | zero | 15 min |
| 2. Evolution (WhatsApp) | Payload real, grupo, foto e PDF de comprovante | chip | 40 min |
| 3. Produção | Tudo junto, na VM | VM | 1 h |

Não há mais Mercado Pago: todo mundo paga na chave Pix da turma e manda o comprovante no grupo. Sem taxa por Pix, sem domínio e sem HTTPS.

---

## Pré-requisitos
- Node **22.13+** (`node -v`) e Yarn 1 (`yarn -v`). O projeto usa `node:sqlite`, que não existe em versões anteriores.
- Docker + Docker Compose (fases 2 e 3).
- Um **chip novo** para o bot, já com WhatsApp ativado num celular, e usado alguns dias como pessoa normal antes de conectar.
- Alguns comprovantes reais de Pix (foto e PDF) feitos para a chave da turma, para testar.

---

## Fase 1: rodar local com o simulador
```bash
cp .env.example .env          # preencha PIX_CHAVE e PIX_RECEBEDOR com os dados reais da chave da turma
yarn install
yarn test                     # esperado: 41 pass, 0 fail
yarn dev                      # abre em http://localhost:3000/sim
```
> `yarn dev` e `yarn start` já carregam o `.env` da pasta (se existir).

No simulador, nesta ordem:
1. Maria e João mandam `oi` (viram mensalistas).
2. "Você (admin)": `!mensalidade valor 20 mes 01/2026` e `!mensalidade valor 20`.
3. Maria anexa (📎) um **comprovante real** de Pix de R$ 40 (foto ou PDF) e envia. **Esperado:** "Maria pagou R$ 40,00 · Quitado: 01/2026, …".
4. Maria manda o mesmo comprovante de novo. **Esperado:** "esse comprovante já foi lançado".
5. Admin: `!saida 120 equipamentos bola nova 10/03` e `!extrato 03/2026`. **Esperado:** saída na categoria Equipamentos.
6. Admin: `!jogo Quinta 20h limite 3`; João manda `vou` e `!convidado Pedro Souza`. **Esperado:** Pedro na lista como convidado de João.

**OK quando:** os 6 passos se comportam como descrito. Se o comprovante do seu banco não for lido (passo 3),
anote o banco e o formato: o ajuste é em `parseReceipt()` (`src/receipt.ts`).

---

## Fase 2: Evolution API (WhatsApp) local
1. No `.env`, defina `EVOLUTION_APIKEY`, `WEBHOOK_TOKEN`, `PG_PASSWORD`, `EVOLUTION_INSTANCE=turma`, `LOG_WEBHOOK=true` e **deixe `GROUP_JID` vazio**.
2. Confira na documentação da Evolution o nome e a versão atuais da imagem. Se mudou, defina `EVOLUTION_IMAGE=...` no `.env`.
3. Suba: `docker compose -f docker-compose.dev.yml --env-file .env up -d`. Rode o bot (`yarn dev` com o `.env`).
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
10. No grupo de teste: `!jogo Teste limite 2`, `vou` (você e o amigo), `!lista`, `!mensalidade valor 1`.
11. Mande no grupo uma **foto** e um **PDF** de comprovante. No log (`LOG_WEBHOOK=true`) confira que vêm como `imageMessage` / `documentMessage` (ou `documentWithCaptionMessage`). O bot baixa o arquivo pela Evolution (`/chat/getBase64FromMediaMessage`); se a sua versão já mandar o arquivo no webhook (`message.base64`), ele usa direto.

**Esperado:** o bot responde no grupo com 1 a 3 s de pausa, e o comprovante dá baixa na mensalidade.
Se o bot não responder: veja se o webhook chega no log; confira `GROUP_JID`, `WEBHOOK_TOKEN` e se `host.docker.internal` resolve (Linux precisa do `extra_hosts`, já no compose).

**OK quando:** comandos e comprovantes (foto e PDF) funcionam no grupo de teste, e seu número é reconhecido como admin.

---

## Fase 3: produção (Magalu Cloud)
1. **VM:** Ubuntu LTS, 2 GB de RAM, 20–40 GB de disco, IP público. Libere só a porta 22 (SSH): o bot não recebe nada da internet.
2. **Docker:**
   ```bash
   curl -fsSL https://get.docker.com | sh
   sudo usermod -aG docker $USER   # saia e entre de novo
   ```
3. **Projeto:** envie o código (`scp turma-bot.zip` ou `git clone`) e crie o `.env` de produção:
   `PIX_CHAVE`, `PIX_RECEBEDOR`, `GROUP_JID` do **grupo da turma**, senhas e tokens longos (`openssl rand -hex 24`).
4. **Subir:** `docker compose up -d --build`, depois `docker compose logs -f bot` (deve mostrar `Chave Pix: ...`).
5. **WhatsApp:** da sua máquina, abra um túnel `ssh -L 8080:localhost:8080 usuario@IP`, crie a instância e escaneie (como na fase 2). A sessão da fase 2 é local e não vale aqui.
6. **Backup diário** do banco (crontab da VM):
   ```bash
   0 4 * * * docker run --rm -v turma-bot_botdata:/data -v $HOME/backups:/b alpine sh -c 'cp /data/turma.db /b/turma-$(date +\%F).db'
   ```
   (Confira o nome do volume com `docker volume ls`. Copie os backups para fora da VM de vez em quando.)
7. Adicione o chip do bot ao **grupo da turma**. Quem falar no grupo vira mensalista; quem nunca fala, cadastre com `!membro Nome 55119...`.
8. Faça um Pix de R$ 1,00 para a chave da turma, mande o comprovante no grupo e confira a baixa (depois desfaça com `!apagarlancamento`).

---

## Checklist de liberação
- [ ] 41 testes passando
- [ ] Comprovante real (foto e PDF) do banco da maioria da turma lido certo
- [ ] `PIX_CHAVE` e `PIX_RECEBEDOR` preenchidos (o bot confere o destinatário)
- [ ] `GROUP_JID` preenchido (o bot ignora outros grupos)
- [ ] `ADMIN_PHONES` com o seu número no formato que aparece no payload
- [ ] `LOG_WEBHOOK` desligado, `SIM_ENABLED=false`
- [ ] Só a porta 22 aberta; a Evolution acessível só por túnel SSH
- [ ] Backup diário rodando e testado (restaure uma vez para ver se abre)
- [ ] Turma avisada: o número novo é o bot, os comandos estão em `!ajuda`, pagar na chave e mandar o comprovante no grupo

## Se o número for banido
1. Os dados estão no volume `botdata`: nada se perde.
2. Novo chip → nova instância na Evolution → escanear QR.
3. Adicionar o chip novo ao grupo. O `GROUP_JID` continua o mesmo.
