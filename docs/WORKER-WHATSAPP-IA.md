# Worker de WhatsApp e IA com LangGraph — Bansir Gás

Manual de operação e manutenção · versão com migração 103 (`LangGraph` + checkpoints PostgreSQL com RLS).

## Arquitetura do Atendimento

O atendimento automatizado utiliza **`@langchain/langgraph`** (`StateGraph`) para conduzir conversas contínuas e naturais, mantendo estado estruturado e histórico compactado por cliente e estabelecimento no PostgreSQL:

- **Grafo (`src/postgres/whatsapp-langgraph.js`)**:
  - `ingest_turn`: Carrega catálogo em estoque, precificação do dia, perfil conhecido do cliente, pedidos recentes, processa pins de localização GPS (`[Localização recebida]`) com validação determinística de área (`verifyDeliveryArea`), valida e baixa notas de voz Ogg/Opus da Meta, e reconcilia mensagens externas desde o último turno.
  - `compact_memory`: Mantém as últimas 20 mensagens integrais e compacta turnos antigos em `conversationSummary`, preservando contexto em conversas longas sem estourar tokens.
  - `agent` ↔ `tools`: Loop controlado (até 4 rodadas por turno) com `Gemini` (`mode: 'AUTO'`, preservando `rawParts`/`thoughtSignature` intra-turno) e ferramentas validadas com `zod`:
    - `consultar_catalogo`
    - `atualizar_pedido` (modo `mesclar` ou `substituir`, endereço, bairro, referência visual, retirada/entrega, pagamento e troco)
    - `limpar_pedido`
    - `confirmar_pedido` (somente após `proposal.presented = true` sem alterações pendentes no mesmo turno)
    - `gerar_link_loja`
    - `consultar_pedidos`
    - `cancelar_pedido`
    - `encaminhar_atendente`
    - `encerrar_sem_resposta`
  - `finalize_turn`: Garante exibição do valor oficial quando há proposta nova pronta para confirmar, persiste o turno no checkpoint sem armazenar binários de áudio no banco e trata falhas de rede/provedor preservando o rascunho.

- **Persistência com RLS (`src/postgres/langgraph-checkpointer.js` + `migrations/postgres/103_whatsapp_langgraph.sql`)**:
  - Tabelas `bansir.assistant_checkpoints` e `bansir.assistant_checkpoint_writes` protegidas por `ENABLE/FORCE ROW LEVEL SECURITY` para `bansir_worker`.
  - Cada conversa usa `thread_id = <tenant_id>:<establishment_id>:<phone>`, com poda automática mantendo os 15 checkpoints mais recentes por conversa.
  - O rascunho de pedido permanece salvo por até 12 horas (ou até o envio/cancelamento do pedido), evitando perda de contexto quando o cliente demora para responder.
  - Em caso de encaminhamento humano (`bansir.assistant_handoff`), a notificação interna lê os itens abertos diretamente do checkpoint do LangGraph e pausa o robô naquele contato por 30 minutos.

- **Domínio de Checkout (`src/postgres/whatsapp-checkout.js`)**:
  - Cálculo determinístico de preços, suplemento unitário, taxa de entrega, retirada na loja, geração de link pré-preenchido (`#cliente=<proof>`) e submissão via `submitStorefrontOrder` sob `bansir_storefront`.
