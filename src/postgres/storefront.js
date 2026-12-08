import {createDeliveryGeocoder} from './delivery-geocoder.js';
import {point} from './delivery-planner.js';
import {verifyDeliveryArea} from './delivery-area.js';
import {routePlanInput,applySuggestedInsertion} from './delivery-route-state.js';
import {deliveryLocation} from './deliveries.js';
import {readProductImage} from './product-images.js';
import {businessStatus} from './business-hours.js';
import {requireFeature} from './features.js';
import {z} from 'zod';
import rateLimit from 'express-rate-limit';
import {randomBytes,createHash} from 'node:crypto';
import {escapeLike, httpError} from './database.js';
import {fiscalDraftHash} from './fiscal.js';
import {normalizePhone,customersForPhone} from './phone.js';
import {createCustomer} from './customers.js';
import {registerSale,saleView} from './sales.js';
import {queueWhatsapp} from './whatsapp.js';
import {pricingDay,productQuote,basketShipping,storeTimeZones} from './product-pricing.js';
import {agreementLock,agreementPermission,customerAgreement} from './agreements.js';
import {
 INDEXNOW_KEY,
 isIndexableStorefront,
 loadPublicStorefrontCatalog,
 pingIndexNow,
 publicStorefrontLlmsTxt,
 renderStorefrontMerchantFeedXml,
 renderStorefrontSsrHtml,
 resolveSpaAssetTags
} from './storefront-seo-ssr.js';

const money=z.number().int().min(0).max(1000000000),slugInput=z.string().regex(/^[a-z0-9][a-z0-9-]{2,62}$/),text=z.string().trim();
const image=z.string().url().max(2048).refine(v=>{try{const u=new URL(v);return u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}},'Use uma URL HTTPS de imagem.');
const googleReviewLink=z.string().trim().url().max(2048).refine(v=>{try{const u=new URL(v);return u.protocol==='https:'&&!u.username&&!u.password;}catch{return false;}},'Informe um link HTTPS válido de avaliação do Google.');
export const businessHoursInput=z.object({enabled:z.boolean().default(false),ignoreWhatsappOutsideHours:z.boolean().default(true),closingSoonMinutes:z.number().int().min(5).max(120).default(30),days:z.array(z.object({day:z.number().int().min(0).max(6),enabled:z.boolean(),open:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),close:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)}).strict().refine(d=>!d.enabled||d.open!==d.close,'Abertura e fechamento devem ser diferentes.')).length(7).refine(rows=>new Set(rows.map(r=>r.day)).size===7,'Informe cada dia uma vez.')}).strict();
export const storefrontConfig=z.object({deliveryRadiusKm:z.number().finite().min(0.1).max(1000).nullable().default(null),businessHours:businessHoursInput.optional(),location:z.object({address:z.string().trim().max(300).default(''),latitude:z.number().min(-90).max(90).nullable().default(null),longitude:z.number().min(-180).max(180).nullable().default(null),showMap:z.boolean().default(false)}).strict().refine(v=>(v.latitude===null)===(v.longitude===null),'Informe latitude e longitude juntas.').refine(v=>!v.showMap||v.latitude!==null,'Informe as coordenadas para exibir o mapa.').default({address:'',latitude:null,longitude:null,showMap:false}),timeZone:z.enum(storeTimeZones).default('America/Cuiaba'),name:text.min(2).max(100),headline:text.min(2).max(120),description:text.max(500).default(''),contactPhone:text.max(40).default('').transform(v=>normalizePhone(v,{optional:true})),primaryColor:z.string().regex(/^#[0-9a-fA-F]{6}$/),backgroundColor:z.string().regex(/^#[0-9a-fA-F]{6}$/),style:z.enum(['modern','classic','bold']).default('modern'),logoUrl:z.union([image,z.literal('')]).default(''),googleReviewUrl:z.union([googleReviewLink,z.literal('')]).default(''),productIds:z.array(z.uuid()).max(200),productImages:z.record(z.uuid(),image).default({}),shippingMode:z.enum(['fixed','regions']).default('regions'),fixedShippingCents:money.default(0),allowPickup:z.boolean().default(true),acceptingOrders:z.boolean().default(true),zones:z.array(z.object({id:text.regex(/^[a-z0-9-]{1,60}$/),name:text.min(1).max(100),feeCents:money}).strict()).max(30),notices:z.array(z.object({title:text.min(1).max(80),body:text.max(400),tone:z.enum(['info','warning','success'])}).strict()).max(6)}).strict()
 .refine(d=>new Set(d.productIds).size===d.productIds.length,'Selecione cada produto uma única vez.')
 .refine(d=>new Set(d.zones.map(z=>z.id)).size===d.zones.length,'Cada região deve ter um identificador único.')
 .refine(d=>d.allowPickup||d.shippingMode==='fixed'||d.zones.length>0,'Habilite retirada ou cadastre uma região de entrega.');
export const defaultStorefront={name:'Ultragas',headline:'Seu gás e sua água, sem complicação.',description:'Escolha seus produtos e envie seu pedido para a loja.',contactPhone:'',primaryColor:'#125bea',backgroundColor:'#f5f8ff',style:'modern',logoUrl:'',googleReviewUrl:'',productIds:[],productImages:{},shippingMode:'regions',fixedShippingCents:0,allowPickup:true,acceptingOrders:true,zones:[],notices:[{title:'Entrega combinada com você',body:'A loja confirma disponibilidade e entrega após receber o pedido.',tone:'info'}]};
const tokenHash=token=>createHash('sha256').update(token).digest('hex');
const escapeXml=s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
let sitemapCache={xml:'',expiresAt:0,pending:null};
let llmsCache={text:'',expiresAt:0,pending:null};
export function clearStorefrontSitemapCache(){sitemapCache={xml:'',expiresAt:0,pending:null};llmsCache={text:'',expiresAt:0,pending:null};}
export async function publicStorefrontSitemap(database,{baseUrl='https://gas.bansir.com.br',clock=()=>new Date()}={}){
 const c=await database.pool.connect();let discard;
 try{
  await c.query('BEGIN READ ONLY');await c.query('SET LOCAL ROLE bansir_storefront');
  const rows=(await c.query('SELECT tenant_id,slug,config,updated_at FROM bansir.storefronts WHERE enabled ORDER BY slug LIMIT 5000')).rows;
  const tenants=new Map();
  const origin=String(baseUrl||'https://gas.bansir.com.br').replace(/\/+$/,'');
  const urls=[];
  for(const r of rows){
   if(!slugInput.safeParse(r.slug).success||!isIndexableStorefront(r.slug,r.config))continue;
   if(!tenants.has(r.tenant_id)){
    await c.query("SELECT set_config('app.tenant_id',$1,true)",[r.tenant_id]);
    tenants.set(r.tenant_id,(await c.query('SELECT bansir.tenant_features() AS f')).rows[0]?.f?.orderLink===true);
   }
   if(!tenants.get(r.tenant_id))continue;
   const storeDate=r.updated_at?new Date(r.updated_at).toISOString().slice(0,10):'';
   const todayDate=pricingDay(r.config?.timeZone,clock()).date;
   const date=storeDate>todayDate?storeDate:todayDate;
   const loc=escapeXml(`${origin}/pedir/${encodeURIComponent(r.slug)}`);
   const lastmod=/^\d{4}-\d{2}-\d{2}$/.test(date)?`\n    <lastmod>${escapeXml(date)}</lastmod>`:'';
   urls.push(`  <url>\n    <loc>${loc}</loc>${lastmod}\n    <changefreq>daily</changefreq>\n    <priority>0.9</priority>\n  </url>`);
  }
  await c.query('COMMIT');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}${urls.length?'\n':''}</urlset>\n`;
 }catch(e){try{await c.query('ROLLBACK');}catch(rollback){discard=rollback;}throw e;}finally{c.release(discard);}
}
export async function publicStorefront(database,slug,checkoutHash,fn){
 const c=await database.pool.connect();let discard;
 try{
  await c.query('BEGIN');await c.query('SET LOCAL ROLE bansir_storefront');
  const store=(await c.query('SELECT tenant_id,establishment_id,slug,config FROM bansir.storefronts WHERE slug=$1',[slugInput.parse(slug)])).rows[0];
  if(!store)throw httpError(404,'Este link de pedidos não está disponível.','STOREFRONT_NOT_FOUND');
  await c.query("SELECT set_config('app.public_checkout','true',true),set_config('app.tenant_id',$1,true),set_config('app.establishment_id',$2,true),set_config('app.checkout_hash',$3,true)",[store.tenant_id,store.establishment_id,checkoutHash||'']);
  await requireFeature(c,'orderLink');
  const result=await fn(c,store);await c.query('COMMIT');return result;
 }catch(e){try{await c.query('ROLLBACK');}catch(rollback){discard=rollback;}throw e;}finally{c.release(discard);}
}
async function checkout(c){const row=(await c.query('SELECT id,phone FROM bansir.checkout_sessions WHERE expires_at>now()')).rows[0];if(!row)throw httpError(401,'Seu atendimento expirou. Informe o celular novamente.','CHECKOUT_EXPIRED');return row;}
const checkoutToken=req=>{const value=req.get('X-Checkout-Token')||'';if(!/^[a-f0-9]{64}$/.test(value))throw httpError(401,'Informe seu celular para iniciar o pedido.','CHECKOUT_REQUIRED');return tokenHash(value);};
const publicOrderInput=z.object({requestKey:z.uuid(),customerName:text.min(2).max(200),preferredPayment:z.enum(['cash','pix','credit_card','debit_card']).optional(),deliveryLocation:deliveryLocation.optional(),deliveryAddress:text.max(1000).default(''),fulfillment:z.enum(['pickup','delivery']),zoneId:text.max(60).default(''),expectedShippingCents:money,items:z.array(z.object({productId:z.uuid(),quantity:z.number().int().min(1).max(100),expectedUnitPriceCents:money.refine(n=>n>0)}).strict()).min(1).max(50)}).strict();

export async function submitStorefrontOrder(c,store,input,clock){
 const data=publicOrderInput.parse(input),fingerprint=fiscalDraftHash(data);
   const session=await checkout(c);
   if(data.deliveryLocation&&data.fulfillment!=='delivery')throw httpError(400,'Localização só se aplica a entrega.','INVALID_LOCATION');
   await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`order:${session.id}:${data.requestKey}`]);
   const previous=(await c.query('SELECT id,status,total_cents,request_hash FROM bansir.storefront_orders WHERE checkout_session_id=$1 AND request_key=$2',[session.id,data.requestKey])).rows[0];
   if(previous){if(previous.request_hash!==fingerprint)throw httpError(409,'Esta tentativa já foi usada com outros produtos.','IDEMPOTENCY_CONFLICT');return {id:previous.id,status:previous.status,totalCents:Number(previous.total_cents)};}
   const allowedPhone=(await c.query('SELECT bansir.storefront_phone_allowed($1,$2,$3) AS allowed',[store.tenant_id,store.establishment_id,session.phone])).rows[0]?.allowed;
   if(!allowedPhone)throw httpError(429,'Você já enviou vários pedidos recentemente. Aguarde alguns minutos ou fale com a loja.','TOO_MANY_ORDERS');
   if(!businessStatus(store.config,clock()).open)throw httpError(409,'A loja não está recebendo pedidos.','STORE_CLOSED');
   if(data.fulfillment==='pickup'&&!store.config.allowPickup)throw httpError(400,'Esta loja trabalha apenas com entrega.','PICKUP_UNAVAILABLE');
   const fixed=store.config.shippingMode==='fixed',zone=data.fulfillment==='delivery'&&!fixed?store.config.zones.find(z=>z.id===data.zoneId):null;
   if(data.fulfillment==='delivery'&&((!fixed&&!zone)||data.deliveryAddress.length<5))throw httpError(400,'Selecione sua região e informe o endereço completo.','DELIVERY_REQUIRED');
   if(data.fulfillment==='delivery'&&fixed&&data.zoneId)throw httpError(400,'Frete fixo não utiliza região.','INVALID_ZONE');
   if(data.fulfillment==='delivery')verifyDeliveryArea(store.config,data.deliveryLocation);
   const normalShipping=data.fulfillment==='delivery'?(fixed?(store.config.fixedShippingCents||0):(zone?.feeCents||0)):0,day=pricingDay(store.config.timeZone,clock());
   if(new Set(data.items.map(i=>i.productId)).size!==data.items.length)throw httpError(400,'Agrupe os itens repetidos.','DUPLICATE_PRODUCT');
   if(data.items.some(i=>!store.config.productIds.includes(i.productId)))throw httpError(400,'Um produto não está mais disponível neste link.','PRODUCT_UNAVAILABLE');
   const products=(await c.query('SELECT id,name,price_cents,fulfillment_pricing,gas_do_povo,gas_do_povo_delivery,stock FROM bansir.products WHERE id=ANY($1::uuid[])',[data.items.map(i=>i.productId)])).rows;
   const items=data.items.map(i=>{const p=products.find(p=>p.id===i.productId);if(!p||p.stock<i.quantity)throw httpError(409,'Um produto não possui a quantidade disponível.','STOCK_UNAVAILABLE');const quote=productQuote(p,day);if(data.fulfillment==='delivery'&&!quote.allowDelivery)throw httpError(409,'Gás do Povo disponível somente para retirada na loja. Remova o produto ou escolha retirada.','PROGRAM_PICKUP_ONLY');const price=data.fulfillment==='delivery'?quote.deliveryCents:quote.pickupCents;if(price!==i.expectedUnitPriceCents)throw httpError(409,'O preço foi atualizado. Recarregue os produtos antes de confirmar.','PRICE_CHANGED');return {productId:p.id,name:p.name,quantity:i.quantity,priceCents:price,singleUnitSupplementCents:quote.singleUnitSupplementCents,deliveryFeePerUnitCents:quote.deliveryFeePerUnitCents,deliveryIncluded:data.fulfillment==='delivery'&&quote.deliveryIncluded,gasDoPovo:quote.gasDoPovo};});
   const shipping=basketShipping(items,data.fulfillment,normalShipping);if(shipping!==data.expectedShippingCents)throw httpError(409,'O frete foi atualizado. Confira o pedido novamente.','SHIPPING_CHANGED');
   const subtotal=items.reduce((n,i)=>n+i.quantity*i.priceCents,0),total=subtotal+shipping;if(total>1000000000)throw httpError(400,'Valor do pedido acima do limite.','INVALID_TOTAL');
   const row=(await c.query(`INSERT INTO bansir.storefront_orders(tenant_id,establishment_id,checkout_session_id,request_key,request_hash,customer_name,delivery_address,fulfillment,zone_id,items,subtotal_cents,shipping_cents,total_cents,pricing_context,delivery_location,preferred_payment,requested_payment)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id,status,total_cents`,[store.tenant_id,store.establishment_id,session.id,data.requestKey,fingerprint,data.customerName,data.deliveryAddress,data.fulfillment,data.zoneId,JSON.stringify(items),subtotal,shipping,total,day,data.deliveryLocation||null,data.preferredPayment||null,data.preferredPayment||'arrange'])).rows[0];
   const orderCode=String(row.id).slice(0,8).toUpperCase(),formattedTotal=(Number(row.total_cents)/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
   await c.query('SELECT bansir.enqueue_storefront_whatsapp($1,$2,$3,$4,$5)',[store.tenant_id,store.establishment_id,row.id,session.phone,`Recebemos seu pedido #${orderCode} (${formattedTotal})! Nossa equipe já está conferindo e avisaremos por aqui assim que for confirmado.`]);
   return {id:row.id,status:row.status,totalCents:Number(row.total_cents)};
}

export function mountPublicStorefront(app,{database,route,clock=()=>new Date(),imageStorage,geocoder=createDeliveryGeocoder()}){
 const sitemapLimit=rateLimit({windowMs:60000,limit:30,standardHeaders:'draft-7',legacyHeaders:false});
 const reads=rateLimit({windowMs:60000,limit:120,standardHeaders:'draft-7',legacyHeaders:false});
 const starts=rateLimit({windowMs:3600000,limit:20,standardHeaders:'draft-7',legacyHeaders:false});
 const writes=rateLimit({windowMs:900000,limit:30,standardHeaders:'draft-7',legacyHeaders:false});
 const serveSitemap=async(_req,res,next)=>{
  try{
   const now=clock().getTime();
   if(!sitemapCache.xml||now>=sitemapCache.expiresAt){
    if(!sitemapCache.pending)sitemapCache.pending=publicStorefrontSitemap(database).then(xml=>{sitemapCache={xml,expiresAt:clock().getTime()+60000,pending:null};return xml;}).catch(err=>{sitemapCache.pending=null;throw err;});
    await sitemapCache.pending;
   }
   res.set({'Content-Type':'application/xml; charset=utf-8','Cache-Control':'public, max-age=300','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'"}).status(200).send(sitemapCache.xml);
  }catch(e){next(e);}
 };
 app.get('/api/v1/public/stores/sitemap.xml',sitemapLimit,serveSitemap);
 app.get('/sitemap.xml',sitemapLimit,serveSitemap);

 const serveLlmsTxt=async(_req,res,next)=>{
  try{
   const now=clock().getTime();
   if(!llmsCache.text||now>=llmsCache.expiresAt){
    if(!llmsCache.pending)llmsCache.pending=publicStorefrontLlmsTxt(database,{clock}).then(text=>{llmsCache={text,expiresAt:clock().getTime()+300000,pending:null};return text;}).catch(err=>{llmsCache.pending=null;throw err;});
    await llmsCache.pending;
   }
   res.set({'Content-Type':'text/markdown; charset=utf-8','Cache-Control':'public, max-age=300','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'"}).status(200).send(llmsCache.text);
  }catch(e){next(e);}
 };
 app.get('/api/v1/public/stores/llms.txt',sitemapLimit,serveLlmsTxt);
 app.get('/llms.txt',sitemapLimit,serveLlmsTxt);

 app.get('/robots.txt',sitemapLimit,(_req,res)=>{
  const txt=[
   'User-agent: OAI-SearchBot',
   'Allow: /api/v1/public/stores/',
   'Allow: /pedir/',
   'Allow: /sitemap.xml',
   'Allow: /llms.txt',
   'Disallow: /api/v1/',
   '',
   'User-agent: ChatGPT-User',
   'Allow: /api/v1/public/stores/',
   'Allow: /pedir/',
   'Allow: /sitemap.xml',
   'Allow: /llms.txt',
   'Disallow: /api/v1/',
   '',
   'User-agent: *',
   'Allow: /api/v1/public/stores/',
   'Allow: /pedir/',
   'Allow: /sitemap.xml',
   'Allow: /llms.txt',
   'Disallow: /api/v1/',
   '',
   'Sitemap: https://gas.bansir.com.br/sitemap.xml',
   ''
  ].join('\n');
  res.set({'Content-Type':'text/plain; charset=utf-8','Cache-Control':'public, max-age=3600','X-Content-Type-Options':'nosniff'}).status(200).send(txt);
 });
 app.get(`/${INDEXNOW_KEY}.txt`,sitemapLimit,(_req,res)=>{
  res.set({'Content-Type':'text/plain; charset=utf-8','Cache-Control':'public, max-age=86400','X-Content-Type-Options':'nosniff'}).status(200).send(INDEXNOW_KEY);
 });

 const ssrCsp="base-uri 'self'; object-src 'none'; frame-ancestors 'none'";
 const serveSsrPage=async(req,res,next)=>{
  try{
   const data=await publicStorefront(database,req.params.slug,null,(c,store)=>loadPublicStorefrontCatalog(c,store,clock));
   const indexable=isIndexableStorefront(data.slug,data.config);
   const assetTags=await resolveSpaAssetTags({clock});
   const html=renderStorefrontSsrHtml(data,{assetTags});
   res.set({
    'Content-Type':'text/html; charset=utf-8',
    'Cache-Control':'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
    'X-Content-Type-Options':'nosniff',
    'X-Frame-Options':'DENY',
    'Referrer-Policy':'strict-origin-when-cross-origin',
    'Content-Security-Policy':ssrCsp,
    'X-Robots-Tag':indexable?'index, follow, max-image-preview:large':'noindex, nofollow'
   }).status(200).send(html);
  }catch(e){
   if(e?.status===404||e?.name==='ZodError'){
    res.set({'Content-Type':'text/html; charset=utf-8','X-Robots-Tag':'noindex, follow'}).status(404).send('<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Loja indisponível | Bansir Gás e Água</title><meta name="robots" content="noindex,follow"></head><body><main><h1>Loja não encontrada</h1><p>Este link de pedidos não está disponível.</p></main></body></html>');
    return;
   }
   next(e);
  }
 };
 app.get('/api/v1/public/stores/:slug/page',reads,serveSsrPage);
 app.get('/pedir/:slug',reads,serveSsrPage);
 app.get('/api/v1/public/stores/:slug/merchant-feed.xml',reads,async(req,res,next)=>{
  try{
   const data=await publicStorefront(database,req.params.slug,null,(c,store)=>loadPublicStorefrontCatalog(c,store,clock));
   const xml=renderStorefrontMerchantFeedXml(data);
   res.set({'Content-Type':'application/xml; charset=utf-8','Cache-Control':'public, max-age=300','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'"}).status(200).send(xml);
  }catch(e){next(e);}
 });

 app.get('/api/v1/public/stores/:slug/products/:id/image',reads,async(req,res,next)=>{
  try{const result=await publicStorefront(database,req.params.slug,null,async(c,store)=>{
   const id=z.uuid().parse(req.params.id);
   if(!store.config.productIds?.includes(id))throw httpError(404,'Imagem não encontrada.','NOT_FOUND');
   const p=(await c.query('SELECT image_id,image_key,image_mime FROM bansir.products WHERE id=$1 AND active',[id])).rows[0];
   if(!p?.image_key)throw httpError(404,'Imagem não encontrada.','NOT_FOUND');
   return readProductImage(p,imageStorage);
  });res.set({'Content-Type':result.mime,'Cache-Control':'public, max-age=86400','X-Content-Type-Options':'nosniff'}).send(result.body);}catch(e){next(e);}
 });
 app.get('/api/v1/public/stores/:slug',reads,route(async req=>({data:await publicStorefront(database,req.params.slug,null,(c,store)=>loadPublicStorefrontCatalog(c,store,clock))})));
 app.post('/api/v1/public/stores/:slug/start',starts,route(async req=>{
  const {phone}=z.object({phone:z.string().min(8).max(40)}).strict().parse(req.body),normalized=normalizePhone(phone),token=randomBytes(32).toString('hex');
  return {status:201,data:await publicStorefront(database,req.params.slug,tokenHash(token),async(c,store)=>{
   if(!businessStatus(store.config,clock()).open)throw httpError(409,'A loja não está recebendo pedidos neste momento.','STORE_CLOSED');
   await c.query('INSERT INTO bansir.checkout_sessions(tenant_id,establishment_id,token_hash,phone) VALUES($1,$2,$3,$4)',[store.tenant_id,store.establishment_id,tokenHash(token),normalized]);
   // Never return customer ID, name, document, address or even whether this phone is registered.
   return {token,phone:normalized};
  })};
 }));
 app.post('/api/v1/public/stores/:slug/resume',starts,route(async req=>{
  const {proof}=z.object({proof:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(req.body);
  const token=randomBytes(32).toString('hex'),hash=tokenHash(token);
  return {status:201,data:await publicStorefront(database,req.params.slug,hash,async(c,store)=>{
   await requireFeature(c,'whatsapp');
   const profile=(await c.query('SELECT bansir.redeem_order_profile($1) AS data',[tokenHash(proof)])).rows[0]?.data;
   if(!profile)throw httpError(410,'Este link expirou ou já foi usado. Envie MEU PEDIDO pelo WhatsApp ou continue com seu celular.','LINK_EXPIRED');
   await c.query('INSERT INTO bansir.checkout_sessions(tenant_id,establishment_id,token_hash,phone) VALUES($1,$2,$3,$4)',[store.tenant_id,store.establishment_id,hash,profile.phone]);
   return {token,phone:profile.phone,profile:profile.details};
  })};
 }));
 app.post('/api/v1/public/stores/:slug/geocode',rateLimit({windowMs:3600000,limit:20,standardHeaders:'draft-7',legacyHeaders:false}),route(async req=>{
  const {address}=z.object({address:z.string().trim().min(8).max(300)}).strict().parse(req.body);
  const origin=await publicStorefront(database,req.params.slug,checkoutToken(req),async(c,store)=>{await checkout(c);return point(store.config.location);});
  const results=await geocoder.search(address,origin,req.params.slug);
  await publicStorefront(database,req.params.slug,checkoutToken(req),async c=>{await checkout(c);});return {data:results};
 }));
 app.post('/api/v1/public/stores/:slug/orders',writes,route(async req=>{
  const data=publicOrderInput.parse(req.body);
  return {status:201,data:await publicStorefront(database,req.params.slug,checkoutToken(req),async(c,store)=>{
   return submitStorefrontOrder(c,store,data,clock);
  })};
 }));
 app.get('/api/v1/public/stores/:slug/orders/:id',reads,route(async req=>({data:await publicStorefront(database,req.params.slug,checkoutToken(req),async c=>{
  await checkout(c);const row=(await c.query('SELECT id,status,total_cents FROM bansir.storefront_orders WHERE id=$1',[z.uuid().parse(req.params.id)])).rows[0];if(!row)throw httpError(404,'Pedido não encontrado.','NOT_FOUND');return {id:row.id,status:row.status,totalCents:Number(row.total_cents)};
 })})));
}

const ordersPeriod=z.enum(['all','today','24h','7d','30d']).default('all');
function ordersSince(parameter){
 return `CASE ${parameter}::text
  WHEN 'today' THEN date_trunc('day',now(),coalesce(
   (SELECT name FROM pg_timezone_names WHERE name=(SELECT config->>'timeZone' FROM bansir.storefronts LIMIT 1)),'America/Cuiaba'))
  WHEN '24h' THEN now()-interval '24 hours'
  WHEN '7d' THEN now()-interval '168 hours'
  WHEN '30d' THEN now()-interval '720 hours'
  ELSE '-infinity'::timestamptz END`;
}
export function mountStorefrontAdmin(app,{scoped}){
 app.get('/api/v1/storefront/settings',scoped('settings',true,async c=>({data:(await c.query('SELECT slug,enabled,config FROM bansir.storefronts')).rows[0]||{slug:'',enabled:false,config:defaultStorefront}})));
 app.put('/api/v1/storefront/settings',scoped('settings',false,async(c,req,member)=>{
  const data=z.object({slug:slugInput,enabled:z.boolean(),config:storefrontConfig}).strict().parse(req.body),i=req.identity;
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`storefront-settings:${i.tenantId}:${i.establishmentId}`]);
  const previous=(await c.query('SELECT config FROM bansir.storefronts')).rows[0]?.config;
  const shipping=c=>({timeZone:c?.timeZone||'America/Cuiaba',shippingMode:c?.shippingMode||'regions',fixedShippingCents:c?.fixedShippingCents||0,zones:c?.zones||[],location:{latitude:c?.location?.latitude??null,longitude:c?.location?.longitude??null},deliveryRadiusKm:c?.deliveryRadiusKm??null,allowPickup:c?.allowPickup??true});
  if(member.owner_user_id!==i.userId&&(!previous||fiscalDraftHash(shipping(previous))!==fiscalDraftHash(shipping(data.config))))throw httpError(403,'Somente o dono do estabelecimento pode alterar o frete e a retirada.','OWNER_REQUIRED');
  const count=(await c.query('SELECT id FROM bansir.products WHERE active AND id=ANY($1::uuid[])',[data.config.productIds])).rowCount;if(count!==data.config.productIds.length)throw httpError(400,'Selecione apenas produtos ativos deste estabelecimento.','INVALID_PRODUCTS');
  if(data.enabled&&!data.config.productIds.length)throw httpError(400,'Escolha os produtos antes de ativar o link.','EMPTY_CATALOG');
  if(previous)await c.query('UPDATE bansir.storefronts SET slug=$3,enabled=$4,config=$5,updated_at=now() WHERE tenant_id=$1 AND establishment_id=$2',[i.tenantId,i.establishmentId,data.slug,data.enabled,data.config]);
  else await c.query('INSERT INTO bansir.storefronts(tenant_id,establishment_id,slug,enabled,config) VALUES($1,$2,$3,$4,$5)',[i.tenantId,i.establishmentId,data.slug,data.enabled,data.config]);
  clearStorefrontSitemapCache();
  if(data.enabled&&isIndexableStorefront(data.slug,data.config)){
   void pingIndexNow([`https://gas.bansir.com.br/pedir/${encodeURIComponent(data.slug)}`,'https://gas.bansir.com.br/llms.txt']);
  }
  return {data};
 }));
 app.get('/api/v1/storefront/conversations',scoped('sales',true,async(c,req)=>{
  const page=z.coerce.number().int().min(0).max(10000).default(0).parse(req.query.page),search=z.string().max(200).default('').parse(req.query.search);
  const result=await c.query(`WITH contacts AS (SELECT phone FROM bansir.meta_messages WHERE message_id NOT LIKE 'attempt:%' AND received_at>=now()-interval '24 hours' UNION SELECT phone FROM bansir.storefront_orders WHERE created_at>=now()-interval '24 hours')
   SELECT p.phone,coalesce(nullif(CASE WHEN customer.name ~ '[[:alpha:]]' THEN customer.name END,''),nullif(CASE WHEN ord.customer_name ~ '[[:alpha:]]' THEN ord.customer_name END,''),p.phone) AS name,
   last_msg.body AS last_message,last_msg.direction,last_msg.received_at AS last_message_at,inbound.last_inbound,
   inbound.last_inbound+interval '24 hours' AS window_expires_at,ord.created_at AS last_order_at,
   (SELECT count(*) FROM bansir.storefront_orders o WHERE o.phone=p.phone) AS order_count,
   coalesce((SELECT jsonb_agg(x ORDER BY x.received_at) FROM (SELECT direction,body,status,received_at FROM bansir.meta_messages WHERE phone=p.phone AND message_id NOT LIKE 'attempt:%' AND received_at>=now()-interval '24 hours' ORDER BY received_at DESC LIMIT 20)x),'[]') AS messages,
   count(*) OVER() AS total
   FROM contacts p
   LEFT JOIN LATERAL(SELECT name FROM bansir.customers WHERE active AND bansir.customer_lookup_phone(phone,import_metadata)=p.phone ORDER BY created_at LIMIT 1) customer ON true
   LEFT JOIN LATERAL(SELECT customer_name,created_at FROM bansir.storefront_orders WHERE phone=p.phone ORDER BY created_at DESC LIMIT 1) ord ON true
   LEFT JOIN LATERAL(SELECT body,direction,received_at FROM bansir.meta_messages WHERE phone=p.phone AND message_id NOT LIKE 'attempt:%' AND received_at>=now()-interval '24 hours' ORDER BY received_at DESC LIMIT 1) last_msg ON true
   LEFT JOIN LATERAL(SELECT max(received_at) AS last_inbound FROM bansir.meta_messages WHERE phone=p.phone AND direction='in') inbound ON true
   WHERE ($1='' OR p.phone ILIKE '%'||$1||'%' ESCAPE '\\' OR customer.name ILIKE '%'||$1||'%' ESCAPE '\\' OR ord.customer_name ILIKE '%'||$1||'%' ESCAPE '\\')
   ORDER BY greatest(last_msg.received_at,ord.created_at) DESC LIMIT 30 OFFSET $2`,[escapeLike(search),page*30]);
  return {data:result.rows.map(({total,...r})=>r),meta:{total:Number(result.rows[0]?.total||0),serverNow:new Date().toISOString()}};
 }));
 app.get('/api/v1/storefront/orders/map',scoped('sales',true,async(c,req)=>{
  const period=ordersPeriod.parse(req.query.period);
  const store=point((await c.query('SELECT config FROM bansir.storefronts')).rows[0]?.config?.location);
  const rows=(await c.query(`SELECT o.id,o.sale_id,o.customer_name,o.delivery_address,o.delivery_location,d.latitude,d.longitude,d.status AS delivery_status,d.delivered_at,d.driver_id,d.version,
   o.status AS order_status,count(*) OVER()::int AS total
   FROM bansir.storefront_orders o LEFT JOIN bansir.delivery_tasks d ON (d.tenant_id,d.establishment_id,d.sale_id)=(o.tenant_id,o.establishment_id,o.sale_id)
   WHERE o.fulfillment='delivery' AND o.status IN('new','accepted') AND o.created_at>=${ordersSince('$1')}
   AND NOT EXISTS(SELECT 1 FROM bansir.sale_cancellations x WHERE(x.tenant_id,x.establishment_id,x.sale_id)=(o.tenant_id,o.establishment_id,o.sale_id))
   AND (d.status IS NULL OR d.status<>'cancelled')
   AND (d.status IS DISTINCT FROM 'delivered' OR d.delivered_at>now()-interval '5 minutes')
   ORDER BY (o.status='new') DESC,o.created_at,o.id LIMIT 1000`,[period])).rows;
  const data=rows.map(o=>({id:o.id,saleId:o.sale_id,deliveryStatus:o.delivery_status,assigned:!!o.driver_id,version:o.version,name:o.customer_name,address:o.delivery_address,point:point(o)||point(o.delivery_location),status:o.delivery_status==='delivered'?'delivered':o.delivery_status==='en_route'?'en_route':o.delivery_status==='failed'?'failed':o.order_status==='accepted'?'accepted':'new',deliveredAt:o.delivered_at}));
  return {data:{store,orders:data,total:rows[0]?.total||0,limited:(rows[0]?.total||0)>1000,updatedAt:new Date().toISOString()}};
 }));
 app.get('/api/v1/storefront/orders',scoped('sales',true,async(c,req)=>{
  const q=z.object({page:z.coerce.number().int().min(0).max(100000).default(0),pageSize:z.coerce.number().int().min(1).max(100).default(30),status:z.enum(['all','new','processed','accepted','rejected','cancelled']).default('all'),period:ordersPeriod,search:z.string().trim().max(200).default('')}).parse(req.query);
  const where=`($1='all' OR status=$1 OR ($1='processed' AND status<>'new'))
   AND ($2='' OR strpos(lower(customer_name||' '||phone||' '||delivery_address||' '||id::text),lower($2))>0)
   AND created_at>=${ordersSince('$3')}`;
  const total=(await c.query(`SELECT count(*)::int AS total FROM bansir.storefront_orders WHERE ${where}`,[q.status,q.search,q.period])).rows[0].total;
  const stats=(await c.query(`SELECT count(*)::int AS total,count(*) FILTER(WHERE status='new')::int AS pending,count(*) FILTER(WHERE status='accepted')::int AS accepted,count(*) FILTER(WHERE status IN('rejected','cancelled'))::int AS closed,(SELECT jsonb_build_object('id',o.id,'createdAt',to_char(o.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) FROM bansir.storefront_orders o WHERE o.status='new' AND o.created_at>=${ordersSince('$1')} ORDER BY o.created_at DESC,o.id DESC LIMIT 1) AS latest_pending FROM bansir.storefront_orders WHERE created_at>=${ordersSince('$1')}`,[q.period])).rows[0];
  const rows=(await c.query(`SELECT *, (SELECT t.status FROM bansir.delivery_tasks t WHERE t.sale_id=storefront_orders.sale_id) AS delivery_status, (SELECT jsonb_build_object('name',u.name,'source',e.action,'confirmedAt',e.created_at,'reportedPayment',e.reported_payment) FROM bansir.delivery_events e JOIN bansir.users u ON u.id=e.user_id WHERE e.sale_id=storefront_orders.sale_id AND e.action IN('complete','complete_pdv') ORDER BY e.created_at DESC LIMIT 1) AS delivery_confirmation FROM bansir.storefront_orders WHERE ${where} ORDER BY (status='new') DESC,CASE WHEN status='new' THEN created_at END ASC,created_at DESC,id LIMIT $4 OFFSET $5`,[q.status,q.search,q.period,q.pageSize,q.page*q.pageSize])).rows;
  return {data:rows.map(o=>({...o,subtotal_cents:Number(o.subtotal_cents),shipping_cents:Number(o.shipping_cents),total_cents:Number(o.total_cents)})),meta:{total,stats,page:q.page,pageSize:q.pageSize}};
 }));
 app.get('/api/v1/storefront/orders/:id/customer-agreement',scoped('sales',true,async(c,req)=>{
  const id=z.uuid().parse(req.params.id);
  const order=(await c.query('SELECT id,phone,customer_name,customer_id,delivery_address FROM bansir.storefront_orders WHERE id=$1',[id])).rows[0];
  if(!order)throw httpError(404,'Pedido não encontrado.','NOT_FOUND');
  let customer=null;
  if(order.customer_id){
   customer=(await c.query('SELECT id,name,phone,document,address FROM bansir.customers WHERE id=$1',[order.customer_id])).rows[0]||null;
  }
  if(!customer&&order.phone){
   const found=await customersForPhone(c,order.phone);
   customer=found[0]||null;
  }
  let agreement=null;
  if(customer){
   agreement=await customerAgreement(c,customer.id);
  }
  return {
   data:{
    hasCustomer:!!customer,
    customer:customer?{id:customer.id,name:customer.name,phone:customer.phone,document:customer.document}:null,
    orderCustomer:{name:order.customer_name,phone:order.phone,address:order.delivery_address},
    agreement:agreement?{
     id:agreement.id,
     name:agreement.name,
     payerName:agreement.payer_name,
     active:agreement.active,
     cutDay:agreement.cut_day,
     dueDay:agreement.due_day
    }:null
   }
  };
 }));
 app.post('/api/v1/storefront/orders/:id/ensure-customer',scoped('sales',false,async(c,req)=>{
  const id=z.uuid().parse(req.params.id);
  const order=(await c.query('SELECT id,phone,customer_name,customer_id,delivery_address FROM bansir.storefront_orders WHERE id=$1',[id])).rows[0];
  if(!order)throw httpError(404,'Pedido não encontrado.','NOT_FOUND');
  const customer=await createCustomer(c,req.identity,{
   name:order.customer_name,
   phone:order.phone,
   document:'',
   address:order.delivery_address
  },{useExisting:true});
  return {status:201,data:customer};
 }));
 app.post('/api/v1/storefront/orders/:id/accept',scoped('sales',false,async(c,req,member)=>{
  const input=z.object({customerConfirmed:z.literal(true),deliveryEmployeeId:z.uuid().optional(),routePlan:routePlanInput.optional(),preferredPayment:z.enum(['cash','pix','credit_card','debit_card']).nullable().optional(),useAgreement:z.boolean().optional(),agreementId:z.uuid().optional()}).strict().parse(req.body),id=z.uuid().parse(req.params.id),i=req.identity;
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`accept:${i.tenantId}:${i.establishmentId}:${id}`]);
  const order=(await c.query('SELECT * FROM bansir.storefront_orders WHERE id=$1',[id])).rows[0];if(!order)throw httpError(404,'Pedido não encontrado.','NOT_FOUND');
  if(order.sale_id)return {data:await saleView(c,order.sale_id)};if(order.status!=='new')throw httpError(409,'Pedido já encerrado.','ORDER_CLOSED');
  if(input.routePlan){await requireFeature(c,'deliveries');if(!input.deliveryEmployeeId||order.fulfillment!=='delivery')throw httpError(400,'Escolha um entregador para aplicar a rota sugerida.','INVALID_ROUTE_PLAN');}
  if(order.requested_agreement_id&&!input.useAgreement&&!input.preferredPayment)throw httpError(409,'Confirme o convênio solicitado ou selecione outra forma de pagamento.','AGREEMENT_PAYMENT_REQUIRED');
  if(input.useAgreement)await agreementLock(c,i);
  const customer=await createCustomer(c,i,{name:order.customer_name,phone:order.phone,document:'',address:order.delivery_address},{useExisting:true});
  if(input.useAgreement){
   await requireFeature(c,'agreements');
   agreementPermission(member,'use');
   const current=await customerAgreement(c,customer.id);
   if(order.requested_agreement_id&&(!current?.active||current.id!==order.requested_agreement_id||input.agreementId&&input.agreementId!==current.id))throw httpError(409,'O convênio solicitado pelo WhatsApp precisa ser conferido antes de faturar.','AGREEMENT_REQUIRED');
   if(input.agreementId&&current?.id!==input.agreementId){
    agreementPermission(member,'manage');
    if(current)throw httpError(409,'Este cliente já tem outro convênio. Use o convênio atual ou altere o vínculo em Convênios.','AGREEMENT_MEMBER_EXISTS');
    if(!(await c.query('SELECT 1 FROM bansir.agreements WHERE id=$1 AND active',[input.agreementId])).rowCount)throw httpError(409,'Escolha um convênio ativo.','AGREEMENT_SUSPENDED');
    await c.query(`INSERT INTO bansir.agreement_members(tenant_id,establishment_id,agreement_id,customer_id,active)
     VALUES($1,$2,$3,$4,true) ON CONFLICT(tenant_id,establishment_id,agreement_id,customer_id) DO UPDATE SET active=true,updated_at=now()`,[i.tenantId,i.establishmentId,input.agreementId,customer.id]);
   }else if(!current?.active)throw httpError(409,'O cliente precisa de um convênio ativo para faturar o pedido.','AGREEMENT_REQUIRED');
  }
  const sale=await registerSale(c,i,member,{requestKey:order.id,items:order.items.map(item=>({productId:item.productId,quantity:item.quantity,expectedUnitPriceCents:item.priceCents})),customerId:customer.id,deliveryMode:order.fulfillment,deliveryAddress:order.delivery_address,deliveryFeeCents:Number(order.shipping_cents),payment:{method:'pending',term:input.useAgreement?'credit':order.fulfillment==='delivery'?'delivery':'pickup'},...(input.deliveryEmployeeId?{deliveryEmployeeId:input.deliveryEmployeeId}:{})},{quotedItems:order.items,preferredPayment:input.preferredPayment===undefined?order.preferred_payment:input.preferredPayment});
  if(order.delivery_location)await c.query("UPDATE bansir.delivery_tasks SET latitude=$2,longitude=$3,accuracy=$4,destination_source='customer-confirmed' WHERE sale_id=$1",[sale.id,order.delivery_location.latitude,order.delivery_location.longitude,order.delivery_location.accuracy]);
  if(input.routePlan)await applySuggestedInsertion(c,i,sale.id,input.deliveryEmployeeId,input.routePlan);
  await c.query("UPDATE bansir.storefront_orders SET status='accepted',sale_id=$2,accepted_by=$3,customer_id=$4,preferred_payment=$5,payment_split=CASE WHEN $6 THEN NULL ELSE payment_split END,updated_at=now() WHERE id=$1",[id,sale.id,i.userId,customer.id,input.preferredPayment===undefined?order.preferred_payment:input.preferredPayment,input.preferredPayment!==undefined||!!input.useAgreement]);
  if(order.phone){
   let message='Seu pedido na loja foi aceito e está sendo preparado!';
   if(input.useAgreement)message+='\nForma de pagamento: convênio.';
   const method=input.preferredPayment===undefined?order.preferred_payment:input.preferredPayment;
   const split=input.preferredPayment===undefined&&!input.useAgreement?order.payment_split:null;
   const pixAmount=split?split.find(p=>p.method==='pix')?.amountCents:(method==='pix'?Number(order.total_cents):null);
   if(split)message+='\nPagamento combinado: '+split.map(p=>({pix:'Pix',cash:'Dinheiro',credit_card:'Crédito',debit_card:'Débito'}[p.method])+': '+(p.amountCents/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'})).join(' + ');
   if(pixAmount&&!input.useAgreement){
    const {rows:[settings]}=await c.query('SELECT pix_key,document_id FROM bansir.store_settings WHERE tenant_id=$1 AND establishment_id=$2',[i.tenantId,i.establishmentId]);
    const key=settings?.pix_key?.trim();
    if(key){
     const amount=(pixAmount/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
     const isCnpj=key.replace(/[^0-9]/g,'')===settings.document_id.replace(/[^0-9]/g,'') && /^([0-9./-]+)$/.test(key) && key.replace(/[^0-9]/g,'').length===14;
     message+=`\nValor no Pix: ${amount}\nChave Pix${isCnpj?' (CNPJ)':''}: ${key}\nApós pagar, envie o comprovante aqui na conversa para a equipe conferir.`;
    }
   }
   await queueWhatsapp(c,i,{key:`storefront:accepted:${id}`,payload:{action:'storefront-status',permission:'sales',phone:order.phone,message}});
  }
  return {status:201,data:sale};
 }));
 app.post('/api/v1/storefront/orders/:id/reject',scoped('sales',false,async(c,req)=>{
  const {reason}=z.object({reason:text.min(3).max(500)}).strict().parse(req.body),id=z.uuid().parse(req.params.id),i=req.identity;
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`accept:${i.tenantId}:${i.establishmentId}:${id}`]);
  const previous=(await c.query('SELECT status,rejection_reason FROM bansir.storefront_orders WHERE id=$1',[id])).rows[0];
  if(previous?.status==='rejected'&&previous.rejection_reason===reason)return {data:{id,status:'rejected'}};
  const result=await c.query("UPDATE bansir.storefront_orders SET status='rejected',rejection_reason=$2,updated_at=now() WHERE id=$1 AND status='new' RETURNING id,phone",[id,reason]);if(!result.rowCount)throw httpError(409,'Pedido já foi encerrado ou não está disponível.','ORDER_CLOSED');
  if(result.rows[0].phone)await queueWhatsapp(c,i,{key:`storefront:rejected:${id}`,payload:{action:'storefront-status',permission:'sales',phone:result.rows[0].phone,message:`Seu pedido não pôde ser atendido: ${reason}`}});
  return {data:{id,status:'rejected'}};
 }));
}

