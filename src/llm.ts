/**
 * PONTO DE PLUG para IA (não implementado no protótipo).
 *
 * Hoje o bot entende comandos (!lista) e frases curtas ("vou", "não vou") por regra.
 * Quando a mensagem menciona @assessor e nada casou, cai aqui. Ideia para a v2:
 *  - chamar a API do Claude pedindo uma saída estruturada (JSON): { intent, args };
 *  - mapear o intent para as mesmas funções de domain.ts (nunca deixar a IA escrever no banco direto);
 *  - exemplos: "@assessor coloca o Pedro como mensalista", "@assessor quanto tem no caixa?".
 * Retorne uma resposta pronta para o grupo, ou null para o bot dizer "não entendi".
 */
export async function llmFallback(_text: string): Promise<string | null> {
  return null;
}
