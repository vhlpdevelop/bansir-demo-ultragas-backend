import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {pricingDay,productQuote,basketShipping} from './product-pricing.js';
import {verifyDeliveryArea} from './delivery-area.js';
import {submitStorefrontOrder} from './storefront-checkout-worker.js';

const hash=value=>createHash('sha256').update(value).digest('hex');
export const PAYMENT_LABELS={cash:'dinheiro',pix:'Pix',credit_card:'cartão de crédito',debit_card:'cartão de débito',arrange:'a combinar com a loja'};
export const formatBrl=cents=>(Number(cents||0)/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
const plain=v=>String(v||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
const landmarkPattern=/\b(estou|tem uma?|port[aã]o|em frente|ao lado|esquina|fundos|casinha|cor |muro |final da rua|lado direito|lado esquerdo)\b/i;

export function joinAddressAndDistrict(address,district){
 const addr=String(address||'').trim(),dist=String(district||'').trim();
 if(!addr)return '';
 if(!dist)return addr;
 if(plain(addr).includes(plain(dist)))return addr;
 return `${addr}, ${dist}`;
}

export function normalizeAddressFields(draft,update,custAddr=''){
 const next={...draft};
 if(update.address!==undefined){
  const addr=String(update.address||'').trim().slice(0,300);
  if(addr){
   const noNumber=!/\d/.test(addr)&&!/\bs\/?n\b/i.test(addr);
   if(noNumber&&!next.sharedDestination&&!next.address&&/\d/.test(custAddr)&&landmarkPattern.test(addr)){
    next.reference=[next.reference,addr].filter(Boolean).join(' · ').slice(0,240);
   }else{
    next.address=addr;
   }
  }
 }
 if(update.district!==undefined){
  const dist=String(update.district||'').trim().slice(0,120);
  if(dist){
   if(landmarkPattern.test(dist)&&dist.split(/\s+/).length>=4){
    next.reference=[next.reference,dist].filter(Boolean).join(' · ').slice(0,240);
   }else{
    next.district=dist;
   }
  }
 }
 if(update.reference!==undefined){
  const ref=String(update.reference||'').trim().slice(0,240);
  if(ref&&(!next.reference||!plain(next.reference).includes(plain(ref)))){
   next.reference=[next.reference,ref].filter(Boolean).join(' · ').slice(0,240);
  }
 }
 return next;
}

function pickupQuote(customer,products,config,now){
 const {items,payment,name}=customer;
 if(!config.allowPickup||!items?.length||items.length>50||!name||name.trim().length<2||!Object.hasOwn(PAYMENT_LABELS,payment))return null;
 const day=pricingDay(config.timeZone,now),lines=[],seen=new Set();
 for(const {productId,quantity} of items){
  const p=products.find(pr=>pr.id===productId);
  if(!p||!config.productIds?.includes(productId)||seen.has(productId)||!Number.isInteger(quantity)||quantity<1||quantity>100||p.stock<quantity)return null;
  seen.add(productId);
  const q=productQuote(p,day);
  if(q.pickupCents<=0)return null;
  lines.push({productId,quantity,name:p.name,expectedUnitPriceCents:q.pickupCents});
 }
 const subtotal=lines.reduce((sum,l)=>sum+l.quantity*l.expectedUnitPriceCents,0);
 if(subtotal>1000000000)return null;
 return {
  subtotalCents:subtotal,
  shippingCents:0,
  totalCents:subtotal,
  lines,
  body:{
   requestKey:randomUUID(),
   customerName:name.trim(),
   fulfillment:'pickup',
   deliveryAddress:'',
   zoneId:'',
   ...(payment==='arrange'?{}:{preferredPayment:payment}),
   expectedShippingCents:0,
   items:lines.map(({productId,quantity,expectedUnitPriceCents})=>({productId,quantity,expectedUnitPriceCents}))
  },
  summary:lines.map(l=>`${l.quantity} × ${l.name}`).join(', ')+`\nCliente: ${name.trim()}\nRetirada na loja · Total: ${formatBrl(subtotal)} · Pagamento: ${PAYMENT_LABELS[payment]}`
 };
}

function deliveryQuote(customer,products,config,now){
 const {items,address,location,payment,name}=customer;
 if(!items?.length||items.length>50||!name||name.trim().length<2||!address||address.length<5||!Object.hasOwn(PAYMENT_LABELS,payment))return null;
 if(location){try{verifyDeliveryArea(config,location);}catch{return null;}}
 else if(config.shippingMode!=='fixed')return null;
 const zone=config.shippingMode==='fixed'?null:config.zones?.find(z=>z.id===customer.zoneId);
 if(config.shippingMode!=='fixed'&&!zone)return null;
 const day=pricingDay(config.timeZone,now),lines=[],seen=new Set();
 for(const {productId,quantity} of items){
  const p=products.find(product=>product.id===productId);
  if(!p||!config.productIds?.includes(productId)||seen.has(productId)||!Number.isInteger(quantity)||quantity<1||quantity>100||p.stock<quantity)return null;
  seen.add(productId);
  const quote=productQuote(p,day);
  if(!quote.allowDelivery||quote.deliveryCents<=0)return null;
  lines.push({...quote,productId,quantity,name:p.name,expectedUnitPriceCents:quote.deliveryCents});
 }
 const shipping=basketShipping(lines,'delivery',zone?.feeCents??config.fixedShippingCents??0);
 const subtotal=lines.reduce((sum,l)=>sum+l.quantity*l.expectedUnitPriceCents,0);
 const total=subtotal+shipping;
 if(total>1000000000)return null;
 return {
  subtotalCents:subtotal,
  shippingCents:shipping,
  totalCents:total,
  lines,
  body:{
   requestKey:randomUUID(),
   customerName:name.trim(),
   fulfillment:'delivery',
   deliveryAddress:address,
   ...(location?{deliveryLocation:location}:{}),
   zoneId:zone?.id||'',
   ...(payment==='arrange'?{}:{preferredPayment:payment}),
   expectedShippingCents:shipping,
   items:lines.map(({productId,quantity,expectedUnitPriceCents})=>({productId,quantity,expectedUnitPriceCents}))
  },
  summary:lines.map(l=>`${l.quantity} × ${l.name}`).join(', ')+`\nCliente: ${name.trim()}\nEntrega: ${address}\nFrete: ${formatBrl(shipping)} · Total: ${formatBrl(total)} · Pagamento: ${PAYMENT_LABELS[payment]}`
 };
}

export function repeatQuote(customer,products,config,now){
 return customer.fulfillment==='pickup'?pickupQuote(customer,products,config,now):deliveryQuote(customer,products,config,now);
}

export function buildEffectiveCustomer(draft,customer){
 const [custAddr='',custRef='']=String(customer?.address||'').split(/\nReferência:\s*/i);
 const fulfillment=draft?.fulfillment||'delivery';
 const baseAddress=draft?.address
  ?joinAddressAndDistrict(draft.address,draft.district)
  :draft?.sharedDestination
   ?(draft.reference?'Ponto compartilhado no WhatsApp':'')
   :custAddr.trim();
 const payNow=draft?.payment||(customer?.agreement?.status==='active'?null:customer?.payment)||null;
 const changeNote=payNow==='cash'&&draft?.changeFor?`Troco para ${formatBrl(Math.round(draft.changeFor*100))}`:'';
 const fullRef=[draft?.reference,!draft?.address&&!draft?.sharedDestination?custRef.trim():'',changeNote].filter(Boolean).join(' · ');
 const fullAddress=fullRef&&baseAddress?`${baseAddress}\nReferência: ${fullRef}`:baseAddress;
 return {
  ...(customer||{}),
  name:String(draft?.customerName||customer?.name||'').trim(),
  items:Array.isArray(draft?.items)?draft.items:[],
  payment:payNow,
  paymentSplit:draft?.paymentSplit||null,
  changeFor:payNow==='cash'?(draft?.changeFor||null):null,
  address:fulfillment==='pickup'?'':fullAddress,
  baseAddress:fulfillment==='pickup'?'':baseAddress,
  district:draft?.district||'',
  reference:fullRef,
  fulfillment,
  zoneId:draft?.sharedDestination?null:(draft?.address?null:(customer?.zoneId||null)),
  location:draft?.sharedDestination?draft.location:(draft?.address?null:(customer?.location||null))
 };
}

export function evaluateDraftState(draft,customer,products,config,now){
 const effective=buildEffectiveCustomer(draft,customer);
 if(!effective.items.length){
  return {effective,missingFields:['items'],readyToConfirm:false,quote:null,estimatedTotalCents:null,shippingCents:null};
 }
 const day=pricingDay(config.timeZone,now);
 const quotedLines=effective.items.map(item=>{
  const p=products.find(pr=>pr.id===item.productId);
  return {item,p,q:p?productQuote(p,day):null};
 });
 const outOfStock=quotedLines.filter(l=>!l.p||l.p.stock<l.item.quantity).map(l=>l.item.name||l.p?.name||l.item.productId);
 if(outOfStock.length){
  return {effective,missingFields:['items'],stockError:`Estoque insuficiente para: ${outOfStock.join(', ')}`,readyToConfirm:false,quote:null};
 }
 const isPickup=effective.fulfillment==='pickup';
 if(isPickup&&!config.allowPickup){
  return {effective,missingFields:['fulfillment'],pickupUnavailable:true,readyToConfirm:false,quote:null};
 }
 const deliveryBlocked=quotedLines.filter(l=>!isPickup&&!l.q?.allowDelivery).map(l=>l.p.name);
 if(deliveryBlocked.length){
  return {effective,missingFields:['fulfillment'],deliveryBlockedProducts:deliveryBlocked,readyToConfirm:false,quote:null};
 }

 let estimatedTotalCents=null,estimatedShippingCents=null;
 if(isPickup&&quotedLines.every(l=>l.p&&l.q)){
  estimatedShippingCents=0;
  estimatedTotalCents=quotedLines.reduce((s,l)=>s+l.item.quantity*l.q.pickupCents,0);
 }else if(!isPickup&&quotedLines.every(l=>l.p&&l.q?.allowDelivery)&&config.shippingMode==='fixed'){
  estimatedShippingCents=basketShipping(quotedLines.map(l=>({...l.q,quantity:l.item.quantity})),'delivery',config.fixedShippingCents||0);
  estimatedTotalCents=quotedLines.reduce((s,l)=>s+l.item.quantity*l.q.deliveryCents,estimatedShippingCents);
 }

 const missingFields=[];
 let areaError=null;
 if(!isPickup){
  if(draft?.sharedDestination){
   if(!draft.location){
    missingFields.push('location_pin');
   }else{
    try{verifyDeliveryArea(config,draft.location);}catch(err){if(!err.status)throw err;areaError=err.message;missingFields.push('delivery_area');}
    if(!areaError&&!draft.address&&!draft.reference)missingFields.push('address_or_reference');
    else if(!areaError&&draft.address&&!draft.reference&&!/\d|\bs\/?n\b/i.test(draft.address))missingFields.push('house_number_or_reference');
   }
  }else{
   const addressHasNumber=Boolean(effective.baseAddress)&&(/\d/.test(effective.baseAddress)||/\bs\/?n\b/i.test(effective.baseAddress));
   const addressHasDistrict=Boolean(draft?.district)||!draft?.address||/\d+\s*(?:[,-]|\s+bairro\s+)\s*[A-Za-zÀ-ÿ]{3,}/i.test(draft.address)||(draft.address.match(/,/g)||[]).length>=2;
   if(!effective.baseAddress||effective.baseAddress.length<5)missingFields.push('address');
   else if(!draft?.location&&draft?.address&&!addressHasNumber)missingFields.push('house_number');
   if(!draft?.location&&Boolean(draft?.address)&&!addressHasDistrict)missingFields.push('district');
  }
 }
 if(!effective.name||effective.name.length<2)missingFields.push('customerName');
 if(effective.payment==='agreement'&&!effective.paymentSplit&&!customer?.agreement?.id){
  const messages={
   inactive:'Seu convênio está inativo. Quer que eu chame um atendente ou prefere pagar de outra forma?',
   ambiguous:'A loja precisa conferir o cadastro deste telefone. Quer que eu chame um atendente?',
   disabled:'O pagamento por convênio está indisponível nesta loja. Quer que eu chame um atendente ou prefere outra forma de pagamento?',
   missing:'Não localizei um convênio para este telefone. A loja precisa ativar o cadastro. Quer que eu chame um atendente?'
  };
  const paymentError=messages[customer?.agreement?.status]||messages.missing;
  return {effective,missingFields:['payment'],paymentError,readyToConfirm:false,quote:null,estimatedTotalCents,estimatedShippingCents};
 }
 if(!effective.paymentSplit&&effective.payment!=='agreement'&&(!effective.payment||!Object.hasOwn(PAYMENT_LABELS,effective.payment)))missingFields.push('payment');

 if(missingFields.length){
  return {effective,missingFields,areaError,readyToConfirm:false,quote:null,estimatedTotalCents,estimatedShippingCents};
 }
 const agreementId=!effective.paymentSplit&&effective.payment==='agreement'?customer.agreement.id:null;
 const quote=repeatQuote(effective.paymentSplit||agreementId?{...effective,payment:'arrange'}:effective,products,config,now);
 if(!quote){
  return {effective,missingFields:['storefront_region_link'],requiresStorefrontLink:true,readyToConfirm:false,quote:null,estimatedTotalCents,estimatedShippingCents};
 }
 if(agreementId){
  quote.body.requestedAgreementId=agreementId;
  quote.summary=quote.summary.replace(PAYMENT_LABELS.arrange,'Convênio (sujeito à conferência da loja)');
 }
 if(effective.paymentSplit){
  const split=effective.paymentSplit;
  if(new Set(split.map(p=>p.method)).size!==split.length||split.reduce((sum,p)=>sum+p.amountCents,0)!==quote.totalCents){
   return {effective,missingFields:['paymentSplit'],paymentError:'Os valores por forma devem somar '+formatBrl(quote.totalCents)+'.',readyToConfirm:false,quote:null,estimatedTotalCents:quote.totalCents};
  }
  quote.body.paymentSplit=split;
  delete quote.body.preferredPayment;
  quote.summary=quote.summary.replace(/Pagamento: [^\n]*$/, 'Pagamento: '+split.map(p=>PAYMENT_LABELS[p.method]+' '+formatBrl(p.amountCents)).join(' + '));
 }
 return {
  effective,
  missingFields:[],
  readyToConfirm:true,
  quote,
  estimatedTotalCents:quote.totalCents,
  estimatedShippingCents:quote.shippingCents
 };
}

// Uses the same RLS, catalog and checkout validations as a browser submission.
export async function asCheckout(c,work){
 await c.query('SAVEPOINT bot_checkout');
 try{
  await c.query('SET LOCAL ROLE bansir_storefront');
  await c.query("SELECT set_config('app.public_checkout','true',true)");
  const result=await work();
  await c.query('RESET ROLE');
  await c.query('RELEASE SAVEPOINT bot_checkout');
  return result;
 }catch(error){
  await c.query('ROLLBACK TO SAVEPOINT bot_checkout');
  throw error;
 }
}

export async function createStorefrontProofLink(c,{tenantId,establishmentId,phone,slug,draft,customer}){
 const effective=buildEffectiveCustomer(draft,customer);
 const base='https://gas.bansir.com.br/pedir/'+encodeURIComponent(slug);
 const link=effective.items.length
  ?`${base}?itens=${encodeURIComponent(effective.items.map(i=>`${i.productId}:${i.quantity}`).join(','))}`
  :base;
 if(!effective.baseAddress&&!effective.name)return link;
 const proof=randomBytes(32).toString('hex');
 const [address,reference='']=String(effective.address||'').split(/\nReferência:\s*/i);
 const profile={
  name:effective.name||'',
  address:address||'',
  reference:reference||'',
  ...(effective.payment&&Object.hasOwn(PAYMENT_LABELS,effective.payment)?{preferredPayment:effective.payment}:{}),
  ...(effective.location?{fulfillment:'delivery',zoneId:effective.zoneId||'',deliveryLocation:effective.location}:{})
 };
 await c.query(`INSERT INTO bansir.whatsapp_checkouts(tenant_id,establishment_id,phone,proof_hash,profile,expires_at)
  VALUES($1,$2,$3,$4,$5,now()+interval '2 hours')
  ON CONFLICT(tenant_id,establishment_id,phone) DO UPDATE SET
  proof_hash=EXCLUDED.proof_hash,profile=EXCLUDED.profile,expires_at=EXCLUDED.expires_at`,
  [tenantId,establishmentId,phone,hash(proof),profile]);
 return `${link}#cliente=${proof}`;
}

export async function submitProposalOrder(c,{tenantId,establishmentId,phone,store,proposal,draftStartedAt,clock}){
 await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[tenantId+establishmentId+phone]);
 if(proposal.createdAt){
  const newerPin=await c.query(`SELECT 1 FROM bansir.meta_messages
   WHERE phone=$1 AND direction='in' AND body LIKE '[Localização recebida]%' AND received_at>$2::timestamptz LIMIT 1`,
   [phone,proposal.createdAt]);
  if(newerPin.rowCount){
   return {ok:false,code:'NEWER_LOCATION_RECEIVED',message:'Recebi uma nova localização após o resumo. Vamos conferir o endereço atualizado antes de enviar.'};
  }
 }
 if(draftStartedAt){
  const superseded=await c.query(`SELECT 1 FROM bansir.bot_recent_orders($1) o WHERE o.created_at >= $2::timestamptz LIMIT 1`,[phone,draftStartedAt]);
  if(superseded.rowCount){
   return {ok:false,code:'ORDER_ALREADY_SUBMITTED',message:'Já existe um pedido registrado recentemente para este atendimento.'};
  }
 }
 if(proposal.offerBody.requestedAgreementId){
  const {rows:[match]}=await c.query('SELECT bansir.whatsapp_customer_agreement($1) AS agreement',[phone]);
  if(match?.agreement?.id!==proposal.offerBody.requestedAgreementId)return {ok:false,code:'AGREEMENT_UNAVAILABLE',message:match?.agreement?.status==='inactive'?'Seu convênio está inativo. Quer que eu chame um atendente?':'A loja precisa conferir o convênio deste telefone. Quer que eu chame um atendente?'};
 }
 const submitted=await asCheckout(c,async()=>{
  const tokenHash=hash(randomBytes(32));
  await c.query("SELECT set_config('app.checkout_hash',$1,true)",[tokenHash]);
  await c.query('INSERT INTO bansir.checkout_sessions(tenant_id,establishment_id,phone,token_hash) VALUES($1,$2,$3,$4)',[tenantId,establishmentId,phone,tokenHash]);
  return submitStorefrontOrder(c,{...store,tenant_id:tenantId,establishment_id:establishmentId},proposal.offerBody,clock);
 });
 await c.query('UPDATE bansir.whatsapp_checkouts SET draft=NULL,draft_until=NULL,confirmation=NULL,offer=NULL WHERE tenant_id=$1 AND establishment_id=$2 AND phone=$3',[tenantId,establishmentId,phone]);
 return {ok:true,orderId:submitted.id,orderCode:String(submitted.id).slice(0,8).toUpperCase(),status:submitted.status,totalCents:submitted.totalCents};
}

export function formatOrderStatusList(orders,queriedCode){
 const labels={new:'aguardando conferência da loja',accepted:'aceito pela loja',pending:'aguardando entregador',assigned:'atribuído ao entregador',en_route:'em rota de entrega',delivered:'entregue',failed:'com tentativa de entrega sem sucesso',cancelled:'cancelado',rejected:'recusado'};
 if(!orders?.length)return {found:false,orders:[],summary:'Nenhum pedido recente encontrado neste WhatsApp.'};
 const normalizedCode=queriedCode?String(queriedCode).replace(/^#/,'').trim().toUpperCase():'';
 const matches=normalizedCode?orders.filter(o=>o.code===normalizedCode):orders;
 if(!matches.length)return {found:false,orders:orders.map(o=>({code:o.code,status:labels[o.state]||o.state})),summary:`Pedido #${normalizedCode} não encontrado entre os pedidos recentes.`};
 return {
  found:true,
  multiple:matches.length>1&&!normalizedCode,
  orders:matches.map(o=>({code:o.code,state:o.state,statusText:labels[o.state]||'em acompanhamento pela loja',createdAt:o.created_at})),
  summary:matches.map(o=>`#${o.code}: ${labels[o.state]||'em acompanhamento pela loja'}`).join(' | ')
 };
}
