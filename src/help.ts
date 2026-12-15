import { plain } from './util.ts';

/**
 * Textos do !ajuda. Um comando por linha de destaque, com a explicação embaixo, para ler bem no celular.
 * A ajuda geral traz só o que todo mundo usa; a de admin é dividida por assunto (!ajuda caixa, ...).
 */
type Item = [command: string, what: string];
const block = (title: string, items: Item[]) => `*${title}*\n\n${items.map(([c, w]) => `▪️ *${c}*\n${w}`).join('\n\n')}`;

const GENERAL = [
  block('⚽ JOGO', [
    ['vou', 'Confirma sua presença'],
    ['não vou', 'Tira seu nome da lista'],
    ['!lista', 'Mostra quem vai'],
    ['!convidado Pedro Souza', 'Coloca um convidado (nome e sobrenome)'],
    ['!tirarconvidado Pedro Souza', 'Tira o convidado que você colocou'],
  ]),
  block('💸 MENSALIDADE', [
    ['!chave', 'Mostra o Pix da turma'],
    ['Mande o comprovante aqui', 'Foto ou PDF: a baixa é automática'],
    ['!pendencias', 'Mostra o que você deve'],
    ['!devendo', 'Mostra quem está devendo'],
  ]),
  block('💰 CAIXA', [
    ['!caixa', 'Saldo e últimos lançamentos'],
    ['!extrato', 'Resumo do mês (ou !extrato 03/2026)'],
    ['!lancamentos', 'Lista os lançamentos'],
  ]),
].join('\n\n\n');

const TOPICS: Record<string, string> = {
  jogo: block('🔒 ADMIN · JOGO', [
    ['!jogo Quinta 12/03 limite 14', 'Abre a lista do jogo'],
    ['!fechar', 'Encerra a lista'],
    ['!cancelar chuva', 'Cancela o jogo (o motivo é opcional)'],
  ]),
  mensalidade: block('🔒 ADMIN · MENSALIDADE', [
    ['!mensalidade valor 20', 'Lança a mensalidade deste mês para todos'],
    ['!mensalidade valor 20 mes 03/2026', 'Lança a de outro mês'],
    ['!pagou Maria 60', 'Dá baixa de R$ 60, dos meses mais antigos para os mais novos'],
    ['!pagou Maria 60 dinheiro 05/03', 'Pago em dinheiro, no dia 05/03'],
    ['!pagou Maria', 'Dá baixa em tudo que ela deve'],
    ['!pendencias Maria', 'Mostra o que ela deve, com o número de cada mês'],
    ['!pagou #15', 'Dá baixa só na pendência 15'],
    ['!cancelarcobranca #15', 'Perdoa a pendência 15'],
  ]),
  caixa: block('🔒 ADMIN · CAIXA', [
    ['!entrada 20 convidados avulso do Pedro', 'Lança uma entrada: valor, categoria e descrição'],
    ['!saida 120 equipamentos bola nova', 'Lança uma saída: valor, categoria e descrição'],
    ['!saida 120 equipamentos bola 10/03 dinheiro', 'Com a data da compra e pago em dinheiro'],
    ['!apagarlancamento #23', 'Apaga um lançamento errado (veja o número em !lancamentos)'],
    ['!categorias', 'Mostra as categorias'],
    ['!categoria nova uniformes saida', 'Cria uma categoria (entrada, saida ou ambos)'],
  ]),
  pessoas: block('🔒 ADMIN · PESSOAS', [
    ['!membro João Silva 5511999990000', 'Cadastra quem ainda não falou no grupo'],
    ['!tipo João convidado', 'Muda o tipo (mensalista ou convidado)'],
    ['!inativo João', 'Para de cobrar e de lembrar'],
    ['!ativo João', 'Volta a cobrar e lembrar'],
  ]),
  agenda: block('🔒 ADMIN · AGENDA', [
    ['!agendar seg 09:00 convocar Quinta 20h limite 14', 'Abre o jogo toda segunda'],
    ['!agendar qui 18:00 lembrar', 'Lembra quem não respondeu'],
    ['!agendar dia 5 10:00 mensalidade valor 20', 'Lança a mensalidade todo dia 5'],
    ['!agendar sex 12:00 devedores', 'Lembra quem está devendo'],
    ['!agenda', 'Mostra os agendamentos'],
    ['!desagendar 2', 'Remove o agendamento 2'],
  ]),
};

const ADMIN_INDEX = block('🔒 AJUDA DO ADMIN', [
  ['!ajuda jogo', 'Abrir, fechar e cancelar jogo'],
  ['!ajuda mensalidade', 'Lançar mensalidade e dar baixa'],
  ['!ajuda caixa', 'Entradas, saídas e categorias'],
  ['!ajuda pessoas', 'Cadastrar e inativar pessoas'],
  ['!ajuda agenda', 'Mensagens automáticas'],
]);

export function helpText(topic: string, isAdmin: boolean): string {
  const t = plain(topic);
  if (t === 'admin') return ADMIN_INDEX;
  if (Object.hasOwn(TOPICS, t)) return TOPICS[t]!;
  return GENERAL + (isAdmin ? '\n\n\n🔒 Comandos de admin: *!ajuda admin*' : '');
}
