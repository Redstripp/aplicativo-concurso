/**
 * src/audio/hardwareTestProtocol.js
 * ============================================================================
 * MÓDULO 3 & 4 — PROTOCOLO DE HOMOLOGAÇÃO PRÁTICA EM DISPOSITIVO FÍSICO REAL
 * ============================================================================
 * IMPORTANTE (TRANSPARÊNCIA DE ENGENHEIRA):
 * Testes automatizados em Node.js validam a lógica de domínio, a fila de eventos,
 * os cálculos de intervalo e a estrutura dos arquivos nativos, mas NÃO substituem
 * o teste em aparelho físico real (Android).
 *
 * Este módulo define os 8 testes práticos obrigatórios em hardware físico,
 * iniciando todos com status 'PENDENTE_TESTE_EM_APARELHO_FISICO', para que
 * jamais um teste simulado seja apresentado como se tivesse sido executado em celular real.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HardwareTestProtocol = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MANDATORY_HARDWARE_TESTS = Object.freeze([
    {
      id: 'HW-01',
      title: 'Bloqueio de tela por mais de 3 minutos',
      objective: 'Confirmar que o StudyAudioMediaService (Media3/ExoPlayer) mantém a reprodução contínua sem cortes quando a CPU entra em deep sleep com a tela apagada por > 3 minutos.',
      steps: [
        '1. Abra uma matéria com um áudio de pelo menos 5 minutos.',
        '2. Inicie a reprodução e bloqueie imediatamente a tela física do celular pelo botão Power.',
        '3. Aguarde mais de 3 minutos sem tocar no aparelho.',
        '4. Desbloqueie a tela e verifique se a reprodução continuou ininterruptamente e se os intervalos ouvidos foram registrados.'
      ],
      expectedOutcome: 'Áudio continua tocando após 3+ minutos de tela apagada, sem suspensão pela WebView.',
      defaultStatus: 'PENDENTE_TESTE_EM_APARELHO_FISICO'
    },
    {
      id: 'HW-02',
      title: 'Troca para outros aplicativos durante a reprodução',
      objective: 'Confirmar que sair do aplicativo e usar outros apps (navegador, mensagens, PDF de questões) mantém a reprodução ativa em segundo plano.',
      steps: [
        '1. Inicie a reprodução de um áudio de estudo.',
        '2. Pressione o botão Home ou alterne para outros aplicativos pesados do celular.',
        '3. Utilize outros aplicativos por 1 a 2 minutos e retorne ao Foco Áudio Concursos.'
      ],
      expectedOutcome: 'Reprodução permanece estável e contínua em segundo plano.',
      defaultStatus: 'PENDENTE_TESTE_EM_APARELHO_FISICO'
    },
    {
      id: 'HW-03',
      title: 'Transição automática de faixa com a tela bloqueada',
      objective: 'Confirmar que, quando um áudio chega ao final natural enquanto a tela está bloqueada, ele é marcado como concluído e o próximo áudio da fila inicia automaticamente sem precisar desbloquear o celular.',
      steps: [
        '1. Selecione o primeiro áudio de uma matéria com pelo menos 2 áudios.',
        '2. Ouça desde o início e bloqueie a tela antes do áudio terminar.',
        '3. Aguarde o término natural do primeiro áudio e o início do segundo com a tela ainda bloqueada.',
        '4. Desbloqueie a tela e confira o status do primeiro áudio.'
      ],
      expectedOutcome: 'Primeiro áudio marcado como Concluído (100% contínuo) e segundo áudio já em reprodução automática.',
      defaultStatus: 'PENDENTE_TESTE_EM_APARELHO_FISICO'
    },
    {
      id: 'HW-04',
      title: 'Controles na Central de Notificações e Tela de Bloqueio',
      objective: 'Verificar os botões de Pausar, Reproduzir, Avançar/Retroceder e Próximo/Anterior diretamente na tela de bloqueio e na barra de notificações do sistema.',
      steps: [
        '1. Com um áudio tocando, bloqueie a tela ou abaixe a barra de notificações do Android.',
        '2. Verifique se o nome personalizado do áudio e o nome da matéria aparecem corretamente.',
        '3. Toque em Pausar e depois em Reproduzir pela notificação.'
      ],
      expectedOutcome: 'Metadados visíveis e resposta imediata aos comandos da tela de bloqueio.',
      defaultStatus: 'PENDENTE_TESTE_EM_APARELHO_FISICO'
    },
    {
      id: 'HW-05',
      title: 'Recebimento de chamada telefônica durante a reprodução (AudioFocus)',
      objective: 'Confirmar que o ExoPlayer pausa automaticamente ao perder o AudioFocus para uma ligação telefônica e preserva o ponto exato de parada.',
      steps: [
        '1. Durante a reprodução de um áudio, receba uma chamada telefônica no aparelho.',
        '2. Verifique se o áudio de estudo pausa imediatamente.',
        '3. Encerre a chamada e verifique a retomada segura no ponto exato em que parou, sem marcar o áudio como concluído.'
      ],
      expectedOutcome: 'Pausa imediata na chamada, posição preservada e retomada sem falsas conclusões.',
      defaultStatus: 'PENDENTE_TESTE_EM_APARELHO_FISICO'
    },
    {
      id: 'HW-06',
      title: 'Avanço (+15s / Seek) e Retrocesso (-15s)',
      objective: 'Verificar o funcionamento dos botões de +15s e -15s e confirmar que avançar um trecho inédito gera lacuna interna e impede conclusão falsa.',
      steps: [
        '1. Inicie um áudio novo e retroceda -15s (trecho já ouvido deve continuar válido).',
        '2. Em outro áudio novo, avance +15s pulando um trecho inédito e deixe tocar até o final.'
      ],
      expectedOutcome: 'Retroceder não prejudica a conclusão; avançar trecho inédito cria lacuna interna e impede que o áudio seja marcado como concluído.',
      defaultStatus: 'PENDENTE_TESTE_EM_APARELHO_FISICO'
    },
    {
      id: 'HW-07',
      title: 'Fechamento inesperado / Parada Forçada (Force Stop) e Recuperação',
      objective: 'Confirmar que, após encerrar o processo do aplicativo abruptamente, ao reabri-lo o áudio interrompido não foi marcado como concluído e a última posição salva é recuperada.',
      steps: [
        '1. Ouça um áudio até cerca da metade (ex.: 45 segundos).',
        '2. Feche o aplicativo abruptamente (ou aplique Forçar Parada nas configurações do Android).',
        '3. Reabra o aplicativo e verifique o card "Continuar de onde parou" e o status do áudio.'
      ],
      expectedOutcome: 'Áudio permanece "Em andamento" (nunca concluído) e recupera a posição salva (~45s).',
      defaultStatus: 'PENDENTE_TESTE_EM_APARELHO_FISICO'
    },
    {
      id: 'HW-08',
      title: 'Auditoria de Zero Conclusão Indevida',
      objective: 'Confirmar em uso real que abrir e fechar um áudio, pausar, pular manualmente para a próxima faixa pela tela de bloqueio ou arrastar a barra para o fim jamais marca o áudio como concluído.',
      steps: [
        '1. Abra um áudio e toque em "Próximo Áudio" (na tela de bloqueio ou no player).',
        '2. Abra outro áudio, pule 1 segundo no meio ou arraste até perto do fim e aguarde terminar.',
        '3. Verifique na Biblioteca o status de ambos os áudios.'
      ],
      expectedOutcome: 'Nenhum dos dois áudios é marcado como Concluído.',
      defaultStatus: 'PENDENTE_TESTE_EM_APARELHO_FISICO'
    }
  ]);

  return {
    MANDATORY_HARDWARE_TESTS
  };
});
