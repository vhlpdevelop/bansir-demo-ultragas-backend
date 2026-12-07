import {z} from 'zod';

const maxAudio=512*1024;
const fail=code=>{throw new Error(code);};
export const DEFAULT_GEMINI_MODEL=process.env.GEMINI_MODEL||'gemini-3.8-flash';

export const AGENT_TOOL_DECLARATIONS=[
 {
  name:'consultar_catalogo',
  description:'Consulta preços reais (retirada e entrega), disponibilidade, taxas de entrega e itens do Gás do Povo. Use sempre antes de informar preços.',
  parameters:{
   type:'OBJECT',
   properties:{
    produtos:{type:'ARRAY',items:{type:'INTEGER'},description:'Índices 1..N do catálogo comercial (vazio para listar opções principais).'},
    gasDoPovo:{type:'BOOLEAN',description:'true se a dúvida for sobre o programa Gás do Povo / vale-gás.'}
   }
  }
 },
 {
  name:'atualizar_pedido',
  description:'Cria ou atualiza o rascunho de pedido salvo na conversa (itens, retirada/entrega, rua e número, bairro, ponto de referência, nome do cliente, forma de pagamento e troco). Recalcula automaticamente o valor oficial e informa quais campos ainda faltam.',
  parameters:{
   type:'OBJECT',
   properties:{
    modoItens:{type:'STRING',enum:['mesclar','substituir'],description:'Use "mesclar" para adicionar/alterar um produto mantendo os demais já no carrinho (quantidade 0 remove o item), ou "substituir" para definir a lista inteira do pedido.'},
    itens:{
     type:'ARRAY',
     items:{
      type:'OBJECT',
      properties:{
       produto:{type:'INTEGER',description:'Índice 1..N do produto no catálogo.'},
       quantidade:{type:'INTEGER',description:'Quantidade desejada (0 para remover no modo mesclar, 1..100 para pedir).'}
      },
      required:['produto','quantidade']
     }
    },
    repetirHabitual:{type:'BOOLEAN',description:'true se o cliente pediu para repetir o pedido habitual/anterior.'},
    fulfillment:{type:'STRING',enum:['delivery','pickup'],description:'pickup para retirar na loja; delivery para entrega.'},
    address:{type:'STRING',description:'Rua e número da entrega (sem misturar descrições visuais longas).'},
    district:{type:'STRING',description:'Nome do bairro apenas (nunca ponto de referência visual).'},
    reference:{type:'STRING',description:'Ponto de referência ou descrição visual (ex.: portão verde, em frente ao mercado, bis na frente).'},
    customerName:{type:'STRING',description:'Nome do cliente.'},
    payment:{type:'STRING',enum:['pix','cash','credit_card','debit_card','agreement'],description:'Forma de pagamento escolhida. Use agreement somente se o cliente solicitar convênio.'},
    paymentSplit:{type:'ARRAY',items:{type:'OBJECT',properties:{method:{type:'STRING',enum:['pix','cash','credit_card','debit_card']},amountCents:{type:'INTEGER'}},required:['method','amountCents']},description:'Pagamento combinado, informe todas as parcelas por meio, em centavos. Exemplo: Pix de R$ 3 e dinheiro de R$ 25 = 300 e 250. Use em vez de payment.'},
    changeFor:{type:'NUMBER',description:'Valor da cédula para troco quando payment=cash (ex.: troco pra 50 => 50).'}
   }
  }
 },
 {
  name:'limpar_pedido',
  description:'Limpa/adia o rascunho atual somente quando o cliente decide não comprar agora e deixar o pedido para outra ocasião.',
  parameters:{type:'OBJECT',properties:{}}
 },
 {
  name:'confirmar_pedido',
  description:'Envia definitivamente o pedido para a loja SOMENTE quando a proposta já foi apresentada anteriormente ao cliente (propostaApresentada=true) e o cliente confirmou sem pedir alterações na mensagem atual.',
  parameters:{type:'OBJECT',properties:{}}
 },
 {
  name:'gerar_link_loja',
  description:'Gera o link da loja online (já preenchido com o carrinho e dados atuais) quando o cliente pede o link/catálogo, quando há muitas variantes ou quando precisa selecionar região no mapa.',
  parameters:{type:'OBJECT',properties:{}}
 },
 {
  name:'consultar_pedidos',
  description:'Consulta o status/andamento dos pedidos recentes já enviados por este cliente.',
  parameters:{
   type:'OBJECT',
   properties:{
    codigo:{type:'STRING',description:'Código opcional de 8 caracteres do pedido (sem #).'}
   }
  }
 },
 {
  name:'cancelar_pedido',
  description:'Lista pedidos elegíveis para cancelamento (confirmado=false) ou executa o cancelamento quando o cliente informa/confirma explicitamente o código do seu pedido (confirmado=true).',
  parameters:{
   type:'OBJECT',
   properties:{
    codigo:{type:'STRING',description:'Código de 8 caracteres do pedido.'},
    confirmado:{type:'BOOLEAN',description:'true apenas quando o cliente confirmou explicitamente cancelar aquele código.'}
   }
  }
 },
 {
  name:'encaminhar_atendente',
  description:'Encaminha para atendimento humano da loja (pausando o robô por 30 min) quando o cliente pede falar com atendente/gerente, pede fiado/prazo/convênio, pede desconto abaixo da tabela ou relata problema.',
  parameters:{
   type:'OBJECT',
   properties:{
    motivo:{type:'STRING',description:'Resumo curto do motivo do encaminhamento.'}
   }
  }
 },
 {
  name:'encerrar_sem_resposta',
  description:'Não envia mensagem quando o cliente apenas agradece ("obrigado", "valeu", emoji) ou se despede após o atendimento já estar resolvido, evitando prolongar a conversa.',
  parameters:{type:'OBJECT',properties:{}}
 }
];

const itemSchema=z.object({
 produto:z.number().int().min(1).max(200),
 quantidade:z.number().int().min(0).max(100)
}).strict();

export const TOOL_SCHEMAS={
 consultar_catalogo:z.object({
  produtos:z.array(z.number().int().min(1).max(200)).max(20).optional(),
  gasDoPovo:z.boolean().optional()
 }).strict(),
 atualizar_pedido:z.object({
  modoItens:z.enum(['mesclar','substituir']).optional(),
  itens:z.array(itemSchema).max(20).optional(),
  repetirHabitual:z.boolean().optional(),
  fulfillment:z.enum(['delivery','pickup']).optional(),
  address:z.string().trim().min(1).max(300).optional(),
  district:z.string().trim().min(1).max(120).optional(),
  reference:z.string().trim().min(1).max(240).optional(),
  customerName:z.string().trim().min(2).max(120).optional(),
  paymentSplit:z.array(z.object({method:z.enum(['pix','cash','credit_card','debit_card']),amountCents:z.number().int().positive().max(1000000000)}).strict()).min(2).max(4).optional(),
  payment:z.enum(['pix','cash','credit_card','debit_card','agreement']).optional(),
  changeFor:z.number().positive().max(1000).optional()
 }).strict(),
 limpar_pedido:z.object({}).strict(),
 confirmar_pedido:z.object({}).strict(),
 gerar_link_loja:z.object({}).strict(),
 consultar_pedidos:z.object({codigo:z.string().trim().max(20).optional()}).strict(),
 cancelar_pedido:z.object({codigo:z.string().trim().max(20).optional(),confirmado:z.boolean().optional()}).strict(),
 encaminhar_atendente:z.object({motivo:z.string().trim().max(160).optional()}).strict(),
 encerrar_sem_resposta:z.object({}).strict()
};

export function validateToolCall(call){
 const schema=TOOL_SCHEMAS[call?.name];
 if(!schema)return {ok:false,error:'Ferramenta desconhecida.'};
 const parsed=schema.safeParse(call.args||{});
 if(!parsed.success)return {ok:false,error:'Parâmetros inválidos para '+call.name+'.'};
 return {ok:true,name:call.name,args:parsed.data};
}

export function buildGeminiContents(history,currentPart){
 const turns=[];
 if(Array.isArray(history)){
  for(const entry of history){
   const role=entry?.role==='model'||entry?.role==='assistant'?'model':'user';
   const text=String(entry?.text??entry?.content??'').trim();
   if(!text)continue;
   if(!turns.length&&role==='model')turns.push({role:'user',parts:[{text:'Olá'}]});
   const last=turns[turns.length-1];
   if(last&&last.role===role)last.parts[0].text=`${last.parts[0].text}\n${text}`;
   else turns.push({role,parts:[{text}]});
  }
 }
 if(!currentPart)return turns;
 if(!turns.length)return [{role:'user',parts:[currentPart]}];
 const last=turns[turns.length-1];
 if(last.role==='user'){
  if(currentPart.text&&last.parts.length===1&&last.parts[0].text){
   last.parts[0].text=`${last.parts[0].text}\n${currentPart.text}`;
  }else{
   last.parts.push(currentPart);
  }
  return turns;
 }
 turns.push({role:'user',parts:[currentPart]});
 return turns;
}

async function limitedBytes(res,max){
 if(Number(res.headers.get('content-length'))>max){await res.body?.cancel();fail('AI_MEDIA_LIMIT');}
 const chunks=[];let length=0;
 for await(const chunk of res.body){length+=chunk.length;if(length>max)fail('AI_MEDIA_LIMIT');chunks.push(chunk);}
 return Buffer.concat(chunks,length);
}

export function shortVoice(bytes){
 // WhatsApp voice notes use one Opus stream; Ogg granules are measured at 48 kHz.
 let pos=0,serial,end=false,lastGranule=0n,packetComplete=false;
 while(pos+27<=bytes.length){
  if(end||bytes.toString('ascii',pos,pos+4)!=='OggS'||bytes[pos+4]!==0)return false;
  const id=bytes.readUInt32LE(pos+14),n=bytes[pos+26],body=pos+27+n;
  if(body>bytes.length||(!pos&&bytes.toString('ascii',body,body+8)!=='OpusHead')||(pos&&serial!==id))return false;
  serial=id;
  let size=0;for(let i=pos+27;i<body;i++)size+=bytes[i];
  const granule=bytes.readBigInt64LE(pos+6);
  if(body+size>bytes.length||granule<-1n||granule>90n*48000n)return false;
  if(granule>=0n){
   if(granule<lastGranule)return false;
   lastGranule=granule;
  }
  packetComplete=n>0&&bytes[body-1]<255&&granule>0n;
  end=Boolean(bytes[pos+5]&4);pos=body+size;
 }
 // WhatsApp can finish on a complete packet without a final EOS flag.
 return packetComplete&&pos===bytes.length;
}

export async function readVoice(input,transport=fetch,signal=AbortSignal.timeout(30_000)){
 const auth={headers:{Authorization:'Bearer '+input.token},redirect:'error',signal};
 const meta=await transport('https://graph.facebook.com/'+input.version+'/'+input.media+'?phone_number_id='+input.pid,auth);
 if(!meta.ok)fail('META_MEDIA_LOOKUP');
 const media=await meta.json();
 if(media.id!==input.media||media.mime_type?.split(';')[0]!=='audio/ogg'||!(media.file_size>0&&media.file_size<=maxAudio))fail('AI_MEDIA_LIMIT');
 const url=new URL(media.url);
 if(url.protocol!=='https:'||url.hostname!=='lookaside.fbsbx.com'||url.username||url.password||url.port)fail('META_MEDIA_HOST');
 const content=await transport(url,auth);
 if(!content.ok)fail('META_MEDIA_DOWNLOAD');
 const bytes=await limitedBytes(content,maxAudio);
 if(!shortVoice(bytes))fail('AI_MEDIA_LIMIT');
 return {inlineData:{mimeType:'audio/ogg',data:bytes.toString('base64')}};
}

export async function callGeminiAgent({
 systemInstruction,
 contents,
 declarations=AGENT_TOOL_DECLARATIONS,
 mode='AUTO',
 model=DEFAULT_GEMINI_MODEL,
 key=process.env.GEMINI_API_KEY,
 transport=fetch,
 maxOutputTokens=650
}={}){
 if(!key)fail('AI_KEY_MISSING');
 const signal=AbortSignal.timeout(60_000);
 const response=await transport(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,{
  method:'POST',
  redirect:'error',
  signal,
  headers:{'content-type':'application/json','x-goog-api-key':key},
  body:JSON.stringify({
   systemInstruction:{parts:[{text:systemInstruction}]},
   contents,
   tools:declarations?.length?[{functionDeclarations:declarations}]:undefined,
   toolConfig:declarations?.length?{functionCallingConfig:{mode}}:undefined,
   generationConfig:{maxOutputTokens,thinkingConfig:{thinkingLevel:'low'}}
  })
 });
 if(!response.ok)fail(response.status===429?'AI_PROVIDER_LIMIT':'AI_PROVIDER_ERROR');
 let body;
 try{body=await response.json();}catch{fail('AI_INVALID_RESPONSE');}
 const rawParts=body.candidates?.[0]?.content?.parts||[];
 const functionCalls=rawParts.filter(p=>p.functionCall).map(p=>p.functionCall);
 const text=rawParts.filter(p=>typeof p.text==='string'&&!p.thought).map(p=>p.text).join('').trim();
 const inputTokens=body.usageMetadata?.promptTokenCount||0;
 const outputTokens=(body.usageMetadata?.candidatesTokenCount||0)+(body.usageMetadata?.thoughtsTokenCount||0);
 return {rawParts,functionCalls,text,inputTokens,outputTokens};
}
