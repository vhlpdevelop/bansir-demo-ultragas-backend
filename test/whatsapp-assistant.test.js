import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {
 buildGeminiContents,
 callGeminiAgent,
 readVoice,
 shortVoice,
 validateToolCall
} from '../src/postgres/gemini-assistant.js';
import {formatProductPriceLine} from '../src/postgres/assistant-products.js';
import {
 formatOrderStatusList,
 joinAddressAndDistrict,
 repeatQuote
} from '../src/postgres/whatsapp-checkout.js';
import {
 PostgresRlsCheckpointSaver,
 buildThreadId
} from '../src/postgres/langgraph-checkpointer.js';
import {
 compactConversationHistory,
 createWhatsAppLangGraph
} from '../src/postgres/whatsapp-langgraph.js';
import {processMetaJob} from '../src/postgres/meta-delivery.js';
import {mediaText} from '../src/postgres/meta-webhook.js';
import {seal,secretContext} from '../src/postgres/secrets.js';
import {splitPayload} from '../deploy/meta-gateway/src/core.js';

const TENANT_ID='11111111-1111-4111-8111-111111111111';
const ESTABLISHMENT_ID='22222222-2222-4222-8222-222222222222';
const USER_ID='33333333-3333-4333-8333-333333333333';
const WATER_ID='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GAS_ID='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function oggPage(body,flag,granule){
 const header=Buffer.alloc(28);
 header.write('OggS');
 header[5]=flag;
 header.writeBigInt64LE(BigInt(granule),6);
 header[26]=1;
 header[27]=body.length;
 return Buffer.concat([header,Buffer.from(body)]);
}

function createInMemoryPgCheckpointerStore(){
 const checkpoints=new Map();
 const writes=new Map();
 return {
  checkpoints,
  writes,
  async query(sql,args=[]){
   if(sql.includes('INSERT INTO bansir.assistant_checkpoints')){
    const [t,e,threadId,ns,cpId,parentId,cpJson,metaJson]=args;
    const key=`${t}|${e}|${threadId}|${ns}`;
    if(!checkpoints.has(key))checkpoints.set(key,new Map());
    checkpoints.get(key).set(cpId,{
     checkpoint_id:cpId,
     parent_checkpoint_id:parentId,
     checkpoint:JSON.parse(cpJson),
     metadata:JSON.parse(metaJson)
    });
    return {rows:[],rowCount:1};
   }
   if(sql.includes('FROM bansir.assistant_checkpoints')&&sql.includes('AND checkpoint_id=$5')){
    const [t,e,threadId,ns,cpId]=args;
    const row=checkpoints.get(`${t}|${e}|${threadId}|${ns}`)?.get(cpId);
    return {rows:row?[row]:[],rowCount:row?1:0};
   }
   if(sql.includes('FROM bansir.assistant_checkpoints')&&sql.includes('ORDER BY checkpoint_id DESC LIMIT 1')){
    const [t,e,threadId,ns]=args;
    const bucket=checkpoints.get(`${t}|${e}|${threadId}|${ns}`);
    if(!bucket||!bucket.size)return {rows:[],rowCount:0};
    const latestId=[...bucket.keys()].sort().reverse()[0];
    return {rows:[bucket.get(latestId)],rowCount:1};
   }
   if(sql.includes('DELETE FROM bansir.assistant_checkpoints')&&sql.includes('OFFSET $5')){
    const [t,e,threadId,ns,keep]=args;
    const bucket=checkpoints.get(`${t}|${e}|${threadId}|${ns}`);
    if(bucket&&bucket.size>keep){
     const stale=[...bucket.keys()].sort().reverse().slice(keep);
     for(const id of stale)bucket.delete(id);
    }
    return {rows:[],rowCount:0};
   }
   if(sql.includes('INSERT INTO bansir.assistant_checkpoint_writes')){
    const [t,e,threadId,ns,cpId,taskId,idx,channel,valJson]=args;
    const key=`${t}|${e}|${threadId}|${ns}|${cpId}`;
    if(!writes.has(key))writes.set(key,new Map());
    const sub=`${taskId}|${idx}`;
    if(!writes.get(key).has(sub)||idx<0){
     writes.get(key).set(sub,{task_id:taskId,idx,channel,value:JSON.parse(valJson)});
    }
    return {rows:[],rowCount:1};
   }
   if(sql.includes('FROM bansir.assistant_checkpoint_writes')){
    const [t,e,threadId,ns,cpId]=args;
    const bucket=writes.get(`${t}|${e}|${threadId}|${ns}|${cpId}`);
    if(!bucket)return {rows:[],rowCount:0};
    const rows=[...bucket.values()].sort((a,b)=>a.task_id.localeCompare(b.task_id)||a.idx-b.idx);
    return {rows,rowCount:rows.length};
   }
   return {rows:[],rowCount:0};
  }
 };
}

test('inbound media and voice metadata cross webhook and gateway cleanly',()=>{
 assert.equal(mediaText({type:'image',image:{id:'1'}}),'[Imagem recebida]');
 assert.equal(mediaText({type:'document',document:{caption:'comprovante pix'}}),'[Documento recebido]: comprovante pix');
 assert.equal(mediaText({type:'location'}),'[Localização recebida]');
 assert.equal(mediaText({type:'audio',audio:{id:'99'}}),'[Áudio]');
 assert.equal(mediaText({type:'text',text:{body:'oi'}}),'oi');

 const event=splitPayload({
  object:'whatsapp_business_account',
  entry:[{id:'12345',changes:[{field:'messages',value:{metadata:{phone_number_id:'23456'},messages:[{type:'audio',id:'wamid.audio',audio:{id:'34567'},from:'5565999999999',timestamp:'1600000000'}]}}]}]
 });
 assert.equal(event[0].events[0].audioId,'34567');
});

test('voice Ogg/Opus validation and Gemini agent adapter guard tokens and tool schemas',async()=>{
 const voice=Buffer.concat([oggPage('OpusHead',2,0),oggPage('data',4,48000)]);
 const unflagged=Buffer.concat([oggPage('OpusHead',2,0),oggPage('data',0,48000)]);
 assert.ok(shortVoice(unflagged));
 assert.equal(shortVoice(unflagged.subarray(0,-1)),false);
 assert.ok(shortVoice(voice));
 assert.equal(shortVoice(Buffer.concat([oggPage('OpusHead',2,0),oggPage('data',4,48000*91)])),false);

 const calls=[];
 const audioPart=await readVoice(
  {media:'34567',pid:'23456',token:'meta-secret-token',version:'v25.0'},
  async url=>{
   calls.push(String(url));
   if(calls.length===1)return Response.json({id:'34567',mime_type:'audio/ogg',file_size:voice.length,url:'https://lookaside.fbsbx.com/media'});
   return new Response(voice);
  }
 );
 assert.equal(audioPart.inlineData.mimeType,'audio/ogg');

 const agentRes=await callGeminiAgent({
  systemInstruction:'Atendente oficial',
  contents:buildGeminiContents([],audioPart),
  key:'gemini-test',
  transport:async(_url,opts)=>{
   assert.equal(opts.headers['x-goog-api-key'],'gemini-test');
   assert.equal(opts.body.includes('meta-secret-token'),false);
   return Response.json({
    candidates:[{content:{parts:[
     {thought:true,text:'pensamento interno',thoughtSignature:'sig-123'},
     {functionCall:{name:'atualizar_pedido',args:{itens:[{produto:1,quantidade:2}],payment:'pix'}}}
    ]}}],
    usageMetadata:{promptTokenCount:30,candidatesTokenCount:10,thoughtsTokenCount:4}
   });
  }
 });
 assert.equal(agentRes.functionCalls.length,1);
 assert.equal(agentRes.rawParts[0].thoughtSignature,'sig-123');
 assert.equal(agentRes.text,'');
 assert.equal(agentRes.inputTokens,30);
 assert.equal(agentRes.outputTokens,14);

 assert.equal(validateToolCall({name:'charge'}).ok,false);
 assert.equal(validateToolCall({name:'atualizar_pedido',args:{itens:[{produto:0,quantidade:1}]}}).ok,false);
 assert.equal(validateToolCall({name:'atualizar_pedido',args:{itens:[{produto:1,quantidade:2}],payment:'pix'}}).ok,true);
});

test('pricing, pickup vs delivery quotes and order status formatting remain exact',()=>{
 const galao={id:WATER_ID,name:'GALÃO 20L AGUA MINERAL',price_cents:1200,stock:10,fulfillment_pricing:{deliveryFeePerUnit:2}};
 const line=formatProductPriceLine(galao,{date:'2026-11-24',saturday:false,timeZone:'America/Cuiaba'},{allowPickup:true,shippingMode:'fixed',fixedShippingCents:0});
 assert.match(line,/retirada R\$\s*12,00 \/ entrega R\$\s*14,00/);

 assert.equal(joinAddressAndDistrict('Rua Safira 455','Marambaia'),'Rua Safira 455, Marambaia');
 assert.equal(joinAddressAndDistrict('Rua Safira, 455, Marambaia','Marambaia'),'Rua Safira, 455, Marambaia');

 const delivery=repeatQuote(
  {name:'Sebastiana Gauna',address:'RUA DAS MAGNETISTAS, 321, MARAMBAIA',location:null,payment:'pix',fulfillment:'delivery',items:[{productId:WATER_ID,quantity:2}]},
  [galao],
  {timeZone:'America/Cuiaba',shippingMode:'fixed',fixedShippingCents:0,allowPickup:true,productIds:[WATER_ID]},
  new Date('2026-11-24T20:00:00Z')
 );
 assert.equal(delivery.shippingCents,400);
 assert.equal(delivery.totalCents,2800);

 const pickup=repeatQuote(
  {name:'Maria',items:[{productId:WATER_ID,quantity:2}],payment:'cash',fulfillment:'pickup'},
  [galao],
  {timeZone:'America/Cuiaba',shippingMode:'fixed',fixedShippingCents:0,allowPickup:true,productIds:[WATER_ID]},
  new Date('2026-11-24T20:00:00Z')
 );
 assert.equal(pickup.shippingCents,0);
 assert.equal(pickup.totalCents,2400);

 const orders=[{code:'1234ABCD',state:'en_route'},{code:'4321DCBA',state:'delivered'}];
 assert.equal(formatOrderStatusList(orders).multiple,true);
 assert.match(formatOrderStatusList(orders,'1234ABCD').summary,/em rota/);
 assert.equal(formatOrderStatusList(orders,'99999999').found,false);
});

test('LangGraph persists context across turns in PostgresRlsCheckpointSaver, blocks conditional confirmations, and submits only confirmed proposals',async()=>{
 const pgStore=createInMemoryPgCheckpointerStore();
 const products=[
  {id:WATER_ID,name:'GALÃO 20L AGUA MINERAL',price_cents:1200,stock:20,fulfillment_pricing:{deliveryFeePerUnit:2}},
  {id:GAS_ID,name:'GÁS GLP 13KG RECARGA',price_cents:14500,stock:10,fulfillment_pricing:{}}
 ];
 const storeConfig={
  name:'Água Pura',
  timeZone:'America/Cuiaba',
  shippingMode:'fixed',
  fixedShippingCents:0,
  allowPickup:true,
  location:{latitude:-21.12,longitude:-56.48},
  deliveryRadiusKm:8,
  productIds:[WATER_ID,GAS_ID]
 };
 let submittedOrders=[];
 const now=new Date('2026-12-03T14:00:00Z');

 const runInScope=async fn=>{
  const client={
   async query(sql,args=[]){
    if(sql.includes('assistant_checkpoint'))return pgStore.query(sql,args);
    if(sql.includes('current_order_bot_store'))return {rows:[{slug:'agua-pura',config:storeConfig}]};
    if(sql.includes('FROM bansir.products'))return {rows:products};
    if(sql.includes('order_bot_customer'))return {rows:[{data:null}]};
    if(sql.includes('bot_recent_orders'))return {rows:submittedOrders};
    if(sql.includes('FROM bansir.meta_messages'))return {rows:[],rowCount:0};
    if(sql.includes('FROM bansir.checkout_sessions'))return {rows:[{id:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',phone:'5567999991111'}]};
    if(sql.includes('FROM bansir.storefront_orders WHERE checkout_session_id'))return {rows:[]};
    if(sql.includes('storefront_phone_allowed'))return {rows:[{allowed:true}]};
    if(sql.includes('INSERT INTO bansir.storefront_orders')){
     const id='abcd1234-0000-4000-8000-000000000001';
     const totalCents=args[12];
     submittedOrders.push({code:'ABCD1234',state:'new',created_at:new Date(now.getTime()+60_000).toISOString()});
     return {rows:[{id,status:'new',total_cents:totalCents}]};
    }
    return {rows:[],rowCount:0};
   }
  };
  return fn(client);
 };

 const threadId=buildThreadId(TENANT_ID,ESTABLISHMENT_ID,'5567999991111');

 // Turn 1: Customer asks for 1 water; graph saves draft in PostgreSQL checkpointer and asks missing details
 {
  let step=0;
  const saver=new PostgresRlsCheckpointSaver({scope:runInScope,tenantId:TENANT_ID,establishmentId:ESTABLISHMENT_ID});
  const graph=createWhatsAppLangGraph({
   checkpointer:saver,
   runInScope,
   clock:()=>now,
   callModel:async()=>{
    step++;
    if(step===1){
     return {
      rawParts:[{functionCall:{name:'atualizar_pedido',args:{modoItens:'substituir',itens:[{produto:1,quantidade:1}]}}}],
      functionCalls:[{name:'atualizar_pedido',args:{modoItens:'substituir',itens:[{produto:1,quantidade:1}]}}],
      text:'',
      inputTokens:50,
      outputTokens:12
     };
    }
    return {
     rawParts:[{text:'Anotei 1 galão de água 20L! Qual é a rua, número, bairro, seu nome e a forma de pagamento?'}],
     functionCalls:[],
     text:'Anotei 1 galão de água 20L! Qual é a rua, número, bairro, seu nome e a forma de pagamento?',
     inputTokens:60,
     outputTokens:20
    };
   }
  });
  const s1=await graph.invoke({turn:null},{configurable:{thread_id:threadId,runtime:{tenantId:TENANT_ID,establishmentId:ESTABLISHMENT_ID,phone:'5567999991111',mid:'m1',text:'Quero 1 galão de água',receivedAt:now}}});
  assert.equal(s1.draft.items.length,1);
  assert.equal(s1.draft.items[0].quantity,1);
  assert.equal(s1.proposal,null);
  assert.match(s1.turn.replyText,/rua/i);
 }

 // Turn 2 (new graph instance reading state from PostgresRlsCheckpointSaver!): Customer sends address, name & cash payment
 {
  let step=0;
  const saver=new PostgresRlsCheckpointSaver({scope:runInScope,tenantId:TENANT_ID,establishmentId:ESTABLISHMENT_ID});
  const graph=createWhatsAppLangGraph({
   checkpointer:saver,
   runInScope,
   clock:()=>now,
   callModel:async({systemInstruction})=>{
    step++;
    // Verify the graph restored the 1 water from Turn 1 in system prompt!
    assert.match(systemInstruction,/GALÃO 20L AGUA MINERAL/);
    if(step===1){
     return {
      rawParts:[{functionCall:{name:'atualizar_pedido',args:{address:'Rua Safira 455',district:'Marambaia',reference:'portão verde',customerName:'Dora Silva',payment:'cash',changeFor:50}}}],
      functionCalls:[{name:'atualizar_pedido',args:{address:'Rua Safira 455',district:'Marambaia',reference:'portão verde',customerName:'Dora Silva',payment:'cash',changeFor:50}}],
      text:'',
      inputTokens:80,
      outputTokens:18
     };
    }
    return {
     rawParts:[{text:'Perfeito, Dora! 1 galão 20L para Rua Safira 455, Marambaia (Ref.: portão verde), pagamento em dinheiro (troco para R$ 50,00), total R$ 14,00. Posso confirmar?'}],
     functionCalls:[],
     text:'Perfeito, Dora! 1 galão 20L para Rua Safira 455, Marambaia (Ref.: portão verde), pagamento em dinheiro (troco para R$ 50,00), total R$ 14,00. Posso confirmar?',
     inputTokens:90,
     outputTokens:25
    };
   }
  });
  const s2=await graph.invoke({turn:null},{configurable:{thread_id:threadId,runtime:{tenantId:TENANT_ID,establishmentId:ESTABLISHMENT_ID,phone:'5567999991111',mid:'m2',text:'Rua Safira 455, Marambaia, portão verde, sou Dora Silva, dinheiro troco pra 50',receivedAt:now}}});
  assert.ok(s2.proposal);
  assert.equal(s2.proposal.presented,true);
  assert.equal(s2.proposal.totalCents,1400);
 }

 // Turn 3: Conditional confirmation ("sim, mas coloca mais uma água e muda pra pix") MUST NOT submit the old R$ 14 order!
 {
  let step=0;
  const saver=new PostgresRlsCheckpointSaver({scope:runInScope,tenantId:TENANT_ID,establishmentId:ESTABLISHMENT_ID});
  const graph=createWhatsAppLangGraph({
   checkpointer:saver,
   runInScope,
   clock:()=>now,
   callModel:async()=>{
    step++;
    if(step===1){
     // Even if the model tries calling both atualizar_pedido AND confirmar_pedido in the same turn, confirmar_pedido is blocked!
     return {
      rawParts:[
       {functionCall:{name:'atualizar_pedido',args:{modoItens:'substituir',itens:[{produto:1,quantidade:2}],payment:'pix'}}},
       {functionCall:{name:'confirmar_pedido',args:{}}}
      ],
      functionCalls:[
       {name:'atualizar_pedido',args:{modoItens:'substituir',itens:[{produto:1,quantidade:2}],payment:'pix'}},
       {name:'confirmar_pedido',args:{}}
      ],
      text:'',
      inputTokens:95,
      outputTokens:20
     };
    }
    return {
     rawParts:[{text:'Atualizei para 2 galões de água no Pix, mantendo entrega na Rua Safira 455! O novo total fica R$ 28,00. Posso confirmar agora?'}],
     functionCalls:[],
     text:'Atualizei para 2 galões de água no Pix, mantendo entrega na Rua Safira 455! O novo total fica R$ 28,00. Posso confirmar agora?',
     inputTokens:100,
     outputTokens:24
    };
   }
  });
  const s3=await graph.invoke({turn:null},{configurable:{thread_id:threadId,runtime:{tenantId:TENANT_ID,establishmentId:ESTABLISHMENT_ID,phone:'5567999991111',mid:'m3',text:'sim, mas coloca mais uma água e muda pra pix',receivedAt:now}}});
  assert.equal(submittedOrders.length,0);
  assert.equal(s3.draft.items[0].quantity,2);
  assert.equal(s3.draft.payment,'pix');
  assert.equal(s3.draft.address,'Rua Safira 455');
  assert.equal(s3.proposal.totalCents,2800);
  assert.equal(s3.proposal.presented,true);
 }

 // Turn 4: Clean confirmation ("pode mandar") submits the R$ 28,00 proposal and clears draft!
 {
  const saver=new PostgresRlsCheckpointSaver({scope:runInScope,tenantId:TENANT_ID,establishmentId:ESTABLISHMENT_ID});
  const graph=createWhatsAppLangGraph({
   checkpointer:saver,
   runInScope,
   clock:()=>now,
   callModel:async()=>({
    rawParts:[{functionCall:{name:'confirmar_pedido',args:{}}}],
    functionCalls:[{name:'confirmar_pedido',args:{}}],
    text:'',
    inputTokens:80,
    outputTokens:10
   })
  });
  const s4=await graph.invoke({turn:null},{configurable:{thread_id:threadId,runtime:{tenantId:TENANT_ID,establishmentId:ESTABLISHMENT_ID,phone:'5567999991111',mid:'m4',text:'pode mandar',receivedAt:now}}});
  assert.equal(submittedOrders.length,1);
  assert.equal(s4.turn.submitted,true);
  assert.equal(s4.draft,null);
  assert.equal(s4.proposal,null);
 }

 // Turn 5: Courtesy "obrigada!" closes silently without spamming
 {
  const saver=new PostgresRlsCheckpointSaver({scope:runInScope,tenantId:TENANT_ID,establishmentId:ESTABLISHMENT_ID});
  const graph=createWhatsAppLangGraph({
   checkpointer:saver,
   runInScope,
   clock:()=>now,
   callModel:async()=>({
    rawParts:[{functionCall:{name:'encerrar_sem_resposta',args:{}}}],
    functionCalls:[{name:'encerrar_sem_resposta',args:{}}],
    text:'',
    inputTokens:50,
    outputTokens:6
   })
  });
  const s5=await graph.invoke({turn:null},{configurable:{thread_id:threadId,runtime:{tenantId:TENANT_ID,establishmentId:ESTABLISHMENT_ID,phone:'5567999991111',mid:'m5',text:'obrigada!',receivedAt:now}}});
  assert.equal(s5.turn.silent,true);
  assert.equal(s5.turn.replyText,'');
 }
});

test('shared GPS pin replaces old destination, media download errors preserve draft, and 429 triggers handoff in processMetaJob',async()=>{
 process.env.FISCAL_ENCRYPTION_KEY=process.env.FISCAL_ENCRYPTION_KEY||randomBytes(32).toString('base64');
 const encryptedToken=seal('test-meta-token',secretContext({tenantId:TENANT_ID,establishmentId:ESTABLISHMENT_ID},'whatsapp-meta'));
 const pgStore=createInMemoryPgCheckpointerStore();
 const now=new Date('2026-12-03T15:00:00Z');
 const pin={latitude:-21.12,longitude:-56.48,address:'Rua Nova, 72'};
 const storeConfig={
  name:'Água Pura',
  timeZone:'America/Cuiaba',
  shippingMode:'fixed',
  fixedShippingCents:0,
  allowPickup:true,
  location:pin,
  deliveryRadiusKm:5,
  productIds:[WATER_ID]
 };
 let currentBody=`[Localização recebida]${JSON.stringify(pin)}`;
 let handoffCalledWith=null;

 const queue={
  async scope(_job,fn){
   const c={
    async query(sql,args=[]){
     if(sql.includes('assistant_checkpoint'))return pgStore.query(sql,args);
     if(sql.includes('ANY(bot_excluded_phones)'))return {rowCount:0,rows:[]};
     if(sql.includes('AND bot_paused'))return {rowCount:0,rows:[]};
     if(sql.includes('whatsapp_manual_reply'))return {rowCount:0,rows:[]};
     if(sql.includes('bot_gate'))return {rows:[{reason:null}]};
     if(sql.includes('tenant_features'))return {rows:[{features:{whatsapp:true,orderLink:true}}]};
     if(sql.includes('SELECT m.body,m.received_at'))return {rows:[{body:currentBody,received_at:now,encrypted_token:encryptedToken,slug:'agua-pura',config:storeConfig}]};
     if(sql.includes('SELECT result FROM bansir.assistant_calls'))return {rows:[]};
     if(sql.includes('reserve_assistant'))return {rows:[{ok:true}]};
     if(sql.includes('current_order_bot_store'))return {rows:[{slug:'agua-pura',config:storeConfig}]};
     if(sql.includes('FROM bansir.products'))return {rows:[{id:WATER_ID,name:'GALÃO 20L AGUA MINERAL',price_cents:1200,stock:10}]};
     if(sql.includes('order_bot_customer'))return {rows:[{data:{name:'Carlos',address:'Rua Antiga, 10',payment:'pix'}}]};
     if(sql.includes('bot_recent_orders'))return {rows:[]};
     if(sql.includes('meta_sender_active'))return {rows:[{allowed:true}]};
     if(sql.includes('FROM bansir.meta_accounts'))return {rows:[{phone_number_id:'123456',waba_id:'654321',encrypted_token:encryptedToken,template_language:'pt_BR'}]};
     if(sql.includes("direction='in'")&&sql.includes("interval '24 hours'"))return {rows:[{1:1}],rowCount:1};
     if(sql.includes('assistant_handoff')){handoffCalledWith=args;return {rows:[]};}
     return {rows:[],rowCount:0};
    }
   };
   return fn(c);
  }
 };

 const metaTransport=async()=>({ok:true,status:200,async text(){return JSON.stringify({messages:[{id:'wamid.sent1'}]});}});

 // 1) Send GPS pin + add 2 waters
 await processMetaJob(
  queue,
  {id:'job-pin',tenant_id:TENANT_ID,establishment_id:ESTABLISHMENT_ID,payload:{action:'assistant',phone:'5567988887777',mid:'wamid.pin',userId:USER_ID,permission:'settings',metaPhoneId:'123456',metaWabaId:'654321'}},
  {
   version:'v22.0',
   clock:()=>now,
   transport:metaTransport,
   callModel:async({systemInstruction})=>{
    assert.match(systemInstruction,/Rua Nova, 72/);
    return {
     rawParts:[{text:'Recebi sua localização na Rua Nova, 72! Qual produto deseja pedir?'}],
     functionCalls:[],
     text:'Recebi sua localização na Rua Nova, 72! Qual produto deseja pedir?',
     inputTokens:40,
     outputTokens:15
    };
   }
  }
 );

 // 2) Simulate voice download failure -> preserves draft & asks to repeat audio
 currentBody='[Áudio]';
 const saver=new PostgresRlsCheckpointSaver({scope:fn=>queue.scope(null,fn),tenantId:TENANT_ID,establishmentId:ESTABLISHMENT_ID});
 await processMetaJob(
  queue,
  {id:'job-audio-err',tenant_id:TENANT_ID,establishment_id:ESTABLISHMENT_ID,payload:{action:'assistant',phone:'5567988887777',mid:'wamid.aud1',media:'999999',userId:USER_ID,permission:'settings',metaPhoneId:'123456',metaWabaId:'654321'}},
  {
   version:'v22.0',
   clock:()=>now,
   transport:metaTransport,
   downloadVoice:async()=>{throw new Error('META_MEDIA_DOWNLOAD');}
  }
 );
 const tupleAfterAudioErr=await saver.getTuple({configurable:{thread_id:buildThreadId(TENANT_ID,ESTABLISHMENT_ID,'5567988887777')}});
 assert.equal(tupleAfterAudioErr.checkpoint.channel_values.draft.address,'Rua Nova, 72');

 // 3) Simulate Gemini 429 limit -> triggers assistant_handoff
 currentBody='Quero falar sobre meu pedido';
 await processMetaJob(
  queue,
  {id:'job-429',tenant_id:TENANT_ID,establishment_id:ESTABLISHMENT_ID,payload:{action:'assistant',phone:'5567988887777',mid:'wamid.429',userId:USER_ID,permission:'settings',metaPhoneId:'123456',metaWabaId:'654321'}},
  {
   version:'v22.0',
   clock:()=>now,
   transport:metaTransport,
   callModel:async()=>{throw new Error('AI_PROVIDER_LIMIT');}
  }
 );
 assert.deepEqual(handoffCalledWith,['5567988887777','AI_PROVIDER_LIMIT']);
});

test('compactConversationHistory summarizes older turns while preserving recent messages and latest request',()=>{
 const longHistory=Array.from({length:32},(_,i)=>({
  id:`m-${i}`,
  role:i%2?'assistant':'user',
  text:`Mensagem número ${i} com informação importante`
 }));
 const compacted=compactConversationHistory(longHistory,'',20);
 assert.equal(compacted.messages.length,20);
 assert.equal(compacted.messages[compacted.messages.length-1].id,'m-31');
 assert.match(compacted.conversationSummary,/Mensagem número 0/);
 assert.match(compacted.conversationSummary,/Mensagem número 11/);

 const geminiTurns=buildGeminiContents(compacted.messages,{text:'pedido final agora'});
 assert.ok(geminiTurns[geminiTurns.length-1].parts[0].text.endsWith('pedido final agora'));
});

test('migration 103 enforces RLS on LangGraph checkpoint tables and updates assistant_handoff',async()=>{
 const sql=await fs.readFile(new URL('../migrations/postgres/103_whatsapp_langgraph.sql',import.meta.url),'utf8');
 assert.match(sql,/CREATE TABLE bansir\.assistant_checkpoints/i);
 assert.match(sql,/CREATE TABLE bansir\.assistant_checkpoint_writes/i);
 assert.match(sql,/ALTER TABLE bansir\.assistant_checkpoints ENABLE ROW LEVEL SECURITY/i);
 assert.match(sql,/ALTER TABLE bansir\.assistant_checkpoints FORCE ROW LEVEL SECURITY/i);
 assert.match(sql,/ALTER TABLE bansir\.assistant_checkpoint_writes ENABLE ROW LEVEL SECURITY/i);
 assert.match(sql,/ALTER TABLE bansir\.assistant_checkpoint_writes FORCE ROW LEVEL SECURITY/i);
 assert.match(sql,/CREATE OR REPLACE FUNCTION bansir\.assistant_handoff/i);
});
