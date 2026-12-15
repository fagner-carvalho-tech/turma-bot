# Turma Bot — assessor de WhatsApp para a turma de futebol

Bot de grupo: confirmação de presença com fila de espera, convidados, mensalidade por mês/ano,
baixa automática lendo o **comprovante do Pix** mandado no grupo, e fluxo de caixa com categorias.
Sem custo por pagamento: todo mundo paga na chave Pix fixa da turma, como já é hoje.

## Stack
TypeScript · Node 22 (`node:sqlite`, sem dependência nativa) · Fastify · SQLite · Evolution API (WhatsApp) ·
leitura de comprovante local e gratuita: `unpdf` (texto do PDF) e `tesseract.js` (OCR de imagem, dicionário em português já incluso).

> **Passo a passo completo (local → WhatsApp → produção): [docs/ROTEIRO.md](docs/ROTEIRO.md)**

## Rodar o protótipo
```bash
yarn install
yarn dev             # http://localhost:3000/sim  (simulador do grupo)
yarn test            # 43 testes
yarn typecheck
```
No simulador: escolha "Você (admin)" e mande `!mensalidade valor 20`; troque para "Maria" e anexe (📎) a foto
ou o PDF de um comprovante de Pix. O bot lê o valor e a data e dá baixa nas mensalidades mais antigas.

## Como funciona
**Pessoas**
- **Mensalista**: quem está no grupo. Qualquer um que fala no grupo é cadastrado como mensalista. Paga a mensalidade.
- **Convidado**: não está no grupo. Qualquer pessoa coloca com `!convidado Pedro Souza [telefone]`
  (nome + sobrenome ou apelido; nome igual ao de um mensalista é recusado). Não gera cobrança.
  Se pagar alguma coisa, o admin lança com `!entrada ... convidados ...`.

**Mensalidade**
1. `!mensalidade valor 20 [mes 03/2026]` cria a pendência "Mensalidade 03/2026" de cada mensalista ativo (uma por mês/ano).
2. A pessoa paga na chave Pix da turma (`PIX_CHAVE`) e manda o comprovante **no grupo**.
3. O bot lê o comprovante e quita **as mensalidades mais antigas primeiro**: R$ 60 com mensalidade de R$ 20 quita 3 meses.
   Se sobrar, vira **crédito** e abate o próximo mês sozinho; se faltar, fica parcial.
4. O bot recusa comprovante repetido (mesmo arquivo ou mesmo ID de transação), Pix para outra chave/nome,
   ou data fora do normal: nesses casos pede para o admin conferir. Foto que não é comprovante é ignorada.
5. Legenda com o nome de uma categoria (ex.: `confraternizacao`) lança naquela categoria em vez de mensalidade.
6. Dinheiro em espécie ou comprovante ilegível: `!pagou Maria 60 dinheiro 05/03` (mesma regra dos mais antigos primeiro).

**Caixa**: cada lançamento tem valor, categoria, descrição, **data do fato** e forma (Pix ou dinheiro).
Categorias iniciais: entradas `mensalidade, convidados`; saídas `aluguel, equipamentos, arbitragem`; ambas `confraternizacao, outros`.

## Comandos
| Quem | Comando |
|---|---|
| Todos | `vou` / `não vou` · `!lista` · `!convidado Nome Sobrenome [telefone]` · `!tirarconvidado Nome` (quem convidou ou admin) · `!pendencias` · `!devendo` · `!chave` · `!caixa` · `!extrato [03/2026 \| 2026]` · `!lancamentos [n]` · `!categorias` · `!ajuda` (admin: `!ajuda admin`) · comprovante (foto/PDF) no grupo |
| Admin (jogo) | `!jogo Quinta 12/03 limite 14` (sem data: usa o dia da semana do título ou hoje) · `!fechar` · `!cancelar [motivo]` |
| Admin (mensalidade) | `!mensalidade valor 20 [mes 03/2026]` · `!pagou Maria 60 [dinheiro] [05/03]` · `!pagou Maria` (tudo que deve) · `!pagou #id` · `!pendencias <nome>` · `!cancelarcobranca #id \| <nome>` (perdoar; o que já foi pago vira crédito) |
| Admin (caixa) | `!entrada 20,00 convidados avulso de Pedro Souza [05/03] [dinheiro]` · `!saida 120,00 equipamentos bola nova [10/03] [dinheiro]` · `!apagarlancamento #id` (se era pagamento de mensalidade, os meses voltam a ficar pendentes) · `!categoria nova <nome> entrada\|saida\|ambos` |
| Admin (pessoas) | `!membro <nome> <telefone> [convidado]` · `!tipo <nome> mensalista\|convidado` · `!inativo <nome>` / `!ativo <nome>` (inativo não recebe mensalidade nem lembrete) |
| Admin (agenda) | `!agendar seg 09:00 convocar Quinta 20h limite 14` · `!agendar qui 18:00 lembrar` · `!agendar dia 5 10:00 mensalidade valor 20` · `!agendar sex 12:00 devedores` · `!agenda` · `!desagendar <n>` |

### Agendador
Dias: `seg…dom` (semanal) ou `dia 1..28` (mensal). Ações: **convocar** (igual ao `!jogo`), **lembrar** (vagas + mensalistas que
ainda não responderam), **mensalidade** (igual ao `!mensalidade`, mês da execução), **devedores** (lista no grupo quem deve, os meses e a chave Pix).
Cada agendamento roda no máximo 1x por dia; se o bot estiver fora do ar na hora, ainda dispara até 2h depois.

O bot não manda mensagem no privado de ninguém: tudo acontece no grupo. Fora de comandos, "vou/não vou", "paguei" e comprovantes, ele fica quieto.

## Arquitetura
```
WhatsApp ⇄ Evolution API ──webhook──▶ /webhook/evolution ─▶ commands.handle() ─▶ domain.ts ─▶ SQLite
                         ◀──sendText── whatsapp.sendReplies (pausa aleatória 1,2–3s)
foto/PDF ─▶ whatsapp.evolutionMediaLoader ─▶ receipt.readReceiptText (unpdf | tesseract) ─▶ receipt.parseReceipt ─▶ registerPayment
```
- `src/commands.ts` — interpreta mensagens e comprovantes e devolve `Reply[]`.
- `src/domain.ts` — regras: presença, convidados, mensalidades, distribuição do pagamento, crédito, caixa, categorias.
- `src/receipt.ts` — extrai texto (PDF/OCR) e acha valor, data, ID da transação (E2E) e destinatário.
- `src/whatsapp.ts` — único arquivo que conhece a Evolution API.
- `src/db.ts` — esquema SQLite e migração automática dos bancos da versão anterior (com Mercado Pago).

## Limites conhecidos
- O bot **lê** o comprovante, mas não consulta o banco: um print editado passaria. As proteções (ID repetido, destinatário, data)
  pegam os casos comuns; confira o extrato da conta de vez em quando.
- O OCR acerta bem valor e data em prints nítidos, mas pode errar caracteres do ID da transação. Comprovante em PDF é lido sem erro.
- Quem paga é quem mandou o comprovante (não o nome escrito nele). Se alguém pagar por outra pessoa, o admin corrige com `!apagarlancamento` + `!pagou`.
- **Conferir o payload da Evolution** com uma mensagem real, inclusive de foto e PDF (ver `whatsapp.ts`).

## Produção (Magalu Cloud ou outra VPS, 2 GB RAM)
1. `cp .env.example .env` e preencha (`GROUP_JID`, `PIX_CHAVE`, `PIX_RECEBEDOR`, tokens, senhas).
2. `docker compose up -d --build`.
3. Acesse a Evolution por túnel SSH (`ssh -L 8080:localhost:8080 ...`), crie a instância e escaneie o QR code com o **chip dedicado**.
4. Adicione o chip ao grupo e descubra o `GROUP_JID` olhando o log do webhook.
5. Backup do volume `botdata` (é o único dado insubstituível).

Nenhuma porta precisa ficar aberta para a internet além do SSH: não há mais webhook de pagamento.

## Cuidados contra banimento
Chip exclusivo e "aquecido" por alguns dias antes de conectar · só reagir ao grupo da turma (`GROUP_JID`) ·
sem mensagens em massa nem DM para quem não salvou o número · poucas mensagens, com pausa entre elas ·
nunca usar um número pessoal. Mesmo assim o risco existe: usar ferramenta não oficial é violação dos termos do WhatsApp.
