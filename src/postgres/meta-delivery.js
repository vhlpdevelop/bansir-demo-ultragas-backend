import {runWhatsAppLangGraphJob} from './whatsapp-langgraph.js';
import {tenantFeatures} from './features.js';
import {unseal,secretContext} from './secrets.js';
import {normalizePhone} from './phone.js';

const terminal=code=>Object.assign(new Error(code),{terminal:true});

async function humanPaused(c,job){
 const phone=normalizePhone(job.payload.phone);
 const numbers=[phone];
 if(/^55\d{2}9[6-9]\d{7}$/.test(phone))numbers.push(phone.slice(0,4)+phone.slice(5));
 return (await c.query(`SELECT 1 FROM bansir.whatsapp_manual_reply WHERE phone=ANY($1::text[])
  AND sent_at>now()-interval '30 minutes'`,[numbers])).rowCount>0;
}

const manualPause={skipped:true,reason:'META_HUMAN_PAUSE'};

export async function processMetaJob(queue,job,{transport=fetch,version=process.env.META_GRAPH_VERSION,clock=()=>new Date(),callModel,downloadVoice,checkpointer}={}){
 if(!/^v\d{1,3}\.\d+$/.test(version||''))throw terminal('META_VERSION_REQUIRED');
 const ai=job.payload.action==='assistant';
 if(ai||job.payload.action==='auto-greeting'){
  const phone=normalizePhone(job.payload.phone);
  const excluded=await queue.scope(job,async c=>(await c.query(
   'SELECT 1 FROM bansir.meta_greetings WHERE tenant_id=$1 AND establishment_id=$2 AND $3=ANY(bot_excluded_phones)',
   [job.tenant_id,job.establishment_id,phone])).rowCount>0);
  if(excluded)return {skipped:true,reason:'META_MANUAL_CONTACT'};
  const paused=await queue.scope(job,async c=>(await c.query(
   'SELECT 1 FROM bansir.meta_greetings WHERE tenant_id=$1 AND establishment_id=$2 AND bot_paused',
   [job.tenant_id,job.establishment_id])).rowCount>0);
  if(paused)return {skipped:true,reason:'META_BOT_PAUSED'};
  if(await queue.scope(job,c=>humanPaused(c,job)))return manualPause;
  const gate=await queue.scope(job,async c=>(await c.query('SELECT bansir.bot_gate($1) AS reason',[job.created_at||clock()])).rows[0]?.reason);
  if(gate)return {skipped:true,reason:gate};
 }

 const outcome=ai?await runWhatsAppLangGraphJob(queue,job,{version,clock,callModel,downloadVoice,checkpointer}):null;
 if(ai&&!outcome)return {skipped:true,reason:'META_CONTEXT_INACTIVE'};
 if(ai&&outcome.submitted)return {submitted:true};
 if(ai&&outcome.silent)return {skipped:true,reason:'META_CONVERSATION_SILENT'};

 const snapshot=await queue.scope(job,async c=>{
  if((ai||job.payload.action==='auto-greeting')&&await humanPaused(c,job))return manualPause;
  const features=await tenantFeatures(c);
  if(!features.whatsapp)throw terminal('META_CONTRACT_DISABLED');
  if(job.payload.action==='auto-greeting'&&!features.orderLink)throw terminal('META_ORDER_LINK_DISABLED');
  const allowed=(await c.query('SELECT bansir.meta_sender_active($1,$2,$3,$4) AS allowed',[job.tenant_id,job.establishment_id,job.payload.userId||null,job.payload.permission||null])).rows[0].allowed;
  if(!allowed)throw terminal('META_SENDER_REVOKED');
  const a=(await c.query('SELECT * FROM bansir.meta_accounts WHERE enabled')).rows[0];if(!a)throw terminal('META_NOT_CONFIGURED');
  if(job.payload.metaPhoneId!==a.phone_number_id||job.payload.metaWabaId!==a.waba_id)throw terminal('META_ACCOUNT_CHANGED');
  const existing=(await c.query("SELECT message_id,status FROM bansir.meta_messages WHERE job_id=$1 ORDER BY (message_id LIKE 'wamid.%') DESC LIMIT 1",[job.id])).rows[0];
  if(existing?.message_id.startsWith('wamid.'))return {existing:true};
  if(existing?.status==='submitting')throw terminal('META_SEND_UNCERTAIN');
  const phone=normalizePhone(job.payload.phone);
  const recent=(await c.query("SELECT 1 FROM bansir.meta_messages WHERE direction='in' AND phone=$1 AND received_at>now()-interval '24 hours' LIMIT 1",[phone])).rowCount;
  const optIn=(await c.query('SELECT opt_in FROM bansir.meta_contacts WHERE phone=$1',[phone])).rows[0]?.opt_in;
  if(job.payload.action==='auto-greeting'){
   const cfg=(await c.query('SELECT * FROM bansir.meta_greetings WHERE enabled')).rows[0];
   if(!cfg||cfg.sender_user_id!==job.payload.userId||cfg.message!==job.payload.message||(cfg.recipient_filter&&cfg.recipient_filter!==phone)||optIn===false)throw terminal('META_GREETING_DISABLED');
   if(!recent)throw terminal('META_GREETING_WINDOW_EXPIRED');
   const followUp=(await c.query("SELECT 1 FROM bansir.jobs WHERE kind='whatsapp' AND id<>$1 AND payload->>'action'='assistant' AND payload->>'phone'=$2 AND created_at>=$3 LIMIT 1",[job.id,phone,job.created_at||clock()])).rowCount;
   if(followUp)return {skipped:true,reason:'META_SUPERSEDED_BY_NEWER'};
  }
  const message=String((ai?outcome?.replyText:job.payload.message)||'');
  if(!message||message.length>4000)throw terminal('META_INVALID_MESSAGE');
  if(job.payload.action==='storefront-status'&&(!recent||optIn===false))return {skipped:true,reason:optIn===false?'META_OPTED_OUT':'META_WINDOW_EXPIRED'};
  let content;
  if(ai||job.payload.action==='auto-greeting'){
   const urlMatch=message.match(/https:\/\/[^\s<>"{}|\\^`[\]]+/i);
   const ctaUrl=outcome?.url||urlMatch?.[0]?.replace(/[.,;!?)]+$/,'');
   content=ctaUrl&&message.length<=1024
    ?{type:'interactive',interactive:{type:'cta_url',body:{text:message},action:{name:'cta_url',parameters:{display_text:'Fazer pedido',url:ctaUrl}}}}
    :{type:'text',text:{body:message,preview_url:false}};
  }else if(recent){
   content={type:'text',text:{body:message,preview_url:false}};
  }else{
   if(!optIn)throw terminal('META_OPT_IN_REQUIRED');
   const name=job.payload.action==='send-voucher'?a.voucher_template:a.delivery_template;
   if(!name)throw terminal('META_TEMPLATE_REQUIRED');
   if(message.length>1024)throw terminal('META_TEMPLATE_TEXT_TOO_LONG');
   content={type:'template',template:{name,language:{code:a.template_language},components:[{type:'body',parameters:[{type:'text',text:message}]}]}};
  }
  await c.query("INSERT INTO bansir.meta_messages(tenant_id,establishment_id,message_id,direction,phone,status,job_id) VALUES($1,$2,$3,'out',$4,'submitting',$5) ON CONFLICT(tenant_id,establishment_id,message_id) DO UPDATE SET status='submitting'",[job.tenant_id,job.establishment_id,'attempt:'+job.id,phone,job.id]);
  return {
   account:a,
   phone,
   message,
   body:{messaging_product:'whatsapp',recipient_type:'individual',to:phone,...content},
   token:unseal(a.encrypted_token,secretContext({tenantId:job.tenant_id,establishmentId:job.establishment_id},'whatsapp-meta'))
  };
 });

 if(snapshot.existing||snapshot.skipped||snapshot.submitted)return snapshot;
 if((ai||job.payload.action==='auto-greeting')&&await queue.scope(job,async c=>{
  if(!await humanPaused(c,job))return false;
  await c.query("UPDATE bansir.meta_messages SET status='skipped' WHERE message_id=$1 AND job_id=$2",['attempt:'+job.id,job.id]);
  return true;
 }))return manualPause;

 let response;
 try{
  response=await transport(`https://graph.facebook.com/${version}/${snapshot.account.phone_number_id}/messages`,{
   method:'POST',
   headers:{Authorization:'Bearer '+snapshot.token,'Content-Type':'application/json'},
   body:JSON.stringify(snapshot.body),
   signal:AbortSignal.timeout(15000),
   redirect:'error'
  });
 }catch{throw terminal('META_SEND_UNCERTAIN');}
 if(response.status===429){
  await queue.scope(job,c=>c.query("UPDATE bansir.meta_messages SET status='retry_allowed' WHERE message_id=$1",['attempt:'+job.id]));
  throw new Error('META_RATE_LIMIT');
 }
 if(response.status>=500)throw terminal('META_SEND_UNCERTAIN');
 if(!response.ok)throw terminal('META_SEND_REJECTED');
 let text;try{text=await response.text();}catch{throw terminal('META_SEND_UNCERTAIN');}
 if(text.length>64000)throw terminal('META_SEND_UNCERTAIN');
 let data;try{data=JSON.parse(text);}catch{throw terminal('META_SEND_UNCERTAIN');}
 const id=data?.messages?.[0]?.id;
 if(typeof id!=='string'||!id.startsWith('wamid.')||id.length>300)throw terminal('META_SEND_UNCERTAIN');
 await queue.scope(job,c=>c.query(
  "INSERT INTO bansir.meta_messages(tenant_id,establishment_id,message_id,direction,phone,status,job_id,body) VALUES($1,$2,$3,'out',$4,'accepted',$5,$6) ON CONFLICT(tenant_id,establishment_id,message_id) DO UPDATE SET job_id=EXCLUDED.job_id,body=EXCLUDED.body",
  [job.tenant_id,job.establishment_id,id,snapshot.phone,job.id,snapshot.message]
 ));
 if(ai&&outcome?.handoff){
  await queue.scope(job,c=>c.query('SELECT bansir.assistant_handoff($1,$2)',[snapshot.phone,outcome.handoffReason||'ATENDIMENTO_SOLICITADO'])).catch(()=>{});
 }
}
