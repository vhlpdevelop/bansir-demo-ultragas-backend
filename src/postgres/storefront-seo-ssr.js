import {businessStatus} from './business-hours.js';
import {pricingDay,productQuote} from './product-pricing.js';

const SCHEMA_DAYS=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const DAY_LABELS_PT=['Domingo','Segunda-feira','Terça-feira','Quarta-feira','Quinta-feira','Sexta-feira','Sábado'];

const DEFAULT_PUBLIC_ORIGIN='https://gas.bansir.com.br';
const DEFAULT_API_ORIGIN='https://api-gas.bansir.com.br';
export const INDEXNOW_KEY=process.env.INDEXNOW_KEY||'bansir8f3a2c91e4d670b5a19e84c2f7d1';

export function isIndexableStorefront(slug,config={}){
 const s=String(slug||'').trim().toLowerCase();
 if(!s)return false;
 if(/(?:^|-)(?:homologacao|homolog|demo|teste|test|sandbox|staging)(?:-|$)/i.test(s))return false;
 const name=normalizeText(config?.name||'');
 if(/\b(?:demonstracao|homologacao|loja de teste|ambiente de teste)\b/.test(name))return false;
 return true;
}

export async function pingIndexNow(urls,{host='gas.bansir.com.br',key=INDEXNOW_KEY,fetchImpl=fetch}={}){
 const list=(Array.isArray(urls)?urls:[]).filter(u=>typeof u==='string'&&u.startsWith(`https://${host}/`));
 if(!list.length||!key)return {ok:false,skipped:true};
 try{
  const res=await fetchImpl('https://api.indexnow.org/indexnow',{
   method:'POST',
   headers:{'Content-Type':'application/json; charset=utf-8'},
   body:JSON.stringify({host,key,keyLocation:`https://${host}/${key}.txt`,urlList:list}),
   signal:AbortSignal.timeout(5000)
  });
  return {ok:res.ok||res.status===202,status:res.status};
 }catch{
  return {ok:false,status:0};
 }
}

export function escapeHtml(value){
 return String(value??'')
  .replace(/&/g,'&amp;')
  .replace(/</g,'&lt;')
  .replace(/>/g,'&gt;')
  .replace(/"/g,'&quot;')
  .replace(/'/g,'&#39;');
}

function escapeXml(value){
 return String(value??'')
  .replace(/&/g,'&amp;')
  .replace(/</g,'&lt;')
  .replace(/>/g,'&gt;')
  .replace(/"/g,'&quot;')
  .replace(/'/g,'&apos;');
}

function escapeJsonLd(payload){
 return JSON.stringify(payload)
  .replace(/</g,'\\u003c')
  .replace(/>/g,'\\u003e')
  .replace(/&/g,'\\u0026');
}

function normalizeText(value){
 return String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
}

export function deriveProductAliases(product){
 const rawName=String(product?.name||'').trim();
 if(!rawName)return [];
 const n=normalizeText(rawName);
 const isNew=/\b(novo|nova|vasilhame|casco|completo)\b/.test(n);
 const aliases=[];

 if(/\b(agua|galao)\b/.test(n)&&/\b20\s*(l|lt|lts|litros?)\b/.test(n)){
  if(isNew)aliases.push('Galão de água 20L completo','Vasilhame de água 20L novo','Água mineral 20L com galão');
  else aliases.push('Água','Água mineral 20L','Galão de água 20 litros','Recarga de água 20L');
 }else if(/\b(agua|galao)\b/.test(n)&&/\b10\s*(l|lt|lts|litros?)\b/.test(n)){
  if(isNew)aliases.push('Galão de água 10L completo','Vasilhame de água 10L novo');
  else aliases.push('Água 10L','Água mineral 10 litros','Galão de água 10L');
 }else if(/\b(glp|gas|botijao|p\s*13)\b/.test(n)&&(/\b13\s*kg\b/.test(n)||/\bp\s*[- ]?13\b/.test(n))){
  if(isNew)aliases.push('Botijão de gás completo 13kg','Casco de gás P13 novo','Botijão P13 com gás');
  else aliases.push('Gás','Gás de cozinha','Botijão de gás 13kg','Gás P13','Recarga de gás 13kg');
 }else if(/\b(glp|gas|botijao|p\s*20)\b/.test(n)&&(/\b20\s*kg\b/.test(n)||/\bp\s*[- ]?20\b/.test(n))){
  aliases.push('Gás P20','Gás para empilhadeira 20kg','Botijão de gás 20kg');
 }else if(/\b(glp|gas|cilindro|p\s*45)\b/.test(n)&&(/\b45\s*kg\b/.test(n)||/\bp\s*[- ]?45\b/.test(n))){
  aliases.push('Gás P45','Cilindro de gás 45kg','Gás comercial 45kg');
 }

 if(product?.gasDoPovo){
  aliases.push('Gás do Povo','Vale-gás');
 }
 return [...new Set(aliases)];
}

function formatBrl(cents){
 return (Number(cents||0)/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
}

function formatDecimalPrice(cents){
 return (Number(cents||0)/100).toFixed(2);
}

function formatPhoneDisplay(raw){
 const digits=String(raw||'').replace(/\D/g,'');
 if(!digits)return '';
 const local=digits.startsWith('55')&&digits.length>=12?digits.slice(2):digits;
 if(local.length===11)return `(${local.slice(0,2)}) ${local.slice(2,7)}-${local.slice(7)}`;
 if(local.length===10)return `(${local.slice(0,2)}) ${local.slice(2,6)}-${local.slice(6)}`;
 return `+${digits}`;
}

export function parseBrazilianAddress(rawAddress){
 const raw=String(rawAddress||'').trim();
 if(!raw)return null;
 const cepMatch=raw.match(/\b(\d{5})-?(\d{3})\b/);
 const postalCode=cepMatch?`${cepMatch[1]}-${cepMatch[2]}`:undefined;
 const ufMatch=raw.match(/,\s*([^,\-]+?)\s*[-/]\s*([A-Z]{2})\b/);
 const addressLocality=ufMatch?ufMatch[1].trim():undefined;
 const addressRegion=ufMatch?ufMatch[2].trim():undefined;
 return {
  '@type':'PostalAddress',
  streetAddress:raw,
  ...(addressLocality?{addressLocality}:{}),
  ...(addressRegion?{addressRegion}:{}),
  ...(postalCode?{postalCode}:{}),
  addressCountry:'BR'
 };
}

export function computeStorefrontProductOffers(product,config){
 const pickupCents=Number(product.pickupCents??product.priceCents??0);
 const deliveryBaseCents=Number(product.deliveryCents??product.priceCents??0);
 const allowPickup=config.allowPickup!==false&&pickupCents>0;
 const allowDelivery=product.allowDelivery!==false&&deliveryBaseCents>0&&(config.shippingMode==='fixed'||(Array.isArray(config.zones)&&config.zones.length>0));

 let deliverySingleCents=null;
 let deliveryMultiCents=null;
 let shippingFeeCents=null;
 let deliveryNote='';

 if(allowDelivery){
  if(product.deliveryFeePerUnitCents!=null){
   const perUnit=Number(product.deliveryFeePerUnitCents||0);
   const singleSup=Number(product.singleUnitSupplementCents||0);
   shippingFeeCents=perUnit+singleSup;
   deliverySingleCents=deliveryBaseCents+shippingFeeCents;
   deliveryMultiCents=singleSup>0?deliveryBaseCents+perUnit:null;
   deliveryNote=singleSup>0
    ?`Entrega 1 un.: ${formatBrl(deliverySingleCents)} · A partir de 2 un.: ${formatBrl(deliveryMultiCents)} cada`
    :`Entrega: ${formatBrl(deliverySingleCents)}`;
  }else if(product.deliveryIncluded){
   shippingFeeCents=0;
   deliverySingleCents=deliveryBaseCents;
   deliveryNote=`Entrega inclusa: ${formatBrl(deliverySingleCents)}`;
  }else if(config.shippingMode==='fixed'){
   const fixed=Number(config.fixedShippingCents||0);
   shippingFeeCents=fixed;
   deliverySingleCents=deliveryBaseCents+fixed;
   deliveryNote=fixed>0
    ?`Entrega: ${formatBrl(deliveryBaseCents)} + taxa fixa ${formatBrl(fixed)}`
    :`Entrega grátis: ${formatBrl(deliverySingleCents)}`;
  }else{
   const zoneFees=(config.zones||[]).map(z=>Number(z.feeCents||0)).filter(Number.isFinite);
   shippingFeeCents=zoneFees.length?Math.min(...zoneFees):0;
   deliverySingleCents=deliveryBaseCents;
   deliveryNote=`Entrega: ${formatBrl(deliveryBaseCents)} + taxa por região`;
  }
 }

 const basePriceCents=allowPickup?pickupCents:(deliveryBaseCents||pickupCents);

 return {
  allowPickup,
  pickupCents:allowPickup?pickupCents:null,
  allowDelivery,
  basePriceCents,
  shippingFeeCents,
  deliverySingleCents,
  deliveryMultiCents,
  deliveryNote
 };
}

function resolveProductImageUrl(product,slug,apiOrigin,fallbackImageUrl){
 const cleanApi=String(apiOrigin||DEFAULT_API_ORIGIN).replace(/\/+$/,'');
 if(product.imageId){
  return `${cleanApi}/api/v1/public/stores/${encodeURIComponent(slug)}/products/${encodeURIComponent(product.id)}/image?v=${encodeURIComponent(product.imageId)}`;
 }
 const raw=String(product.imageUrl||'').trim();
 if(/^https?:\/\//i.test(raw))return raw;
 if(raw.startsWith('/api/'))return `${cleanApi}${raw}`;
 return fallbackImageUrl||'';
}

function summarizeDescription(text,max=160){
 const clean=String(text||'').replace(/\s+/g,' ').trim();
 if(!clean||clean.length<=max)return clean;
 const sliced=clean.slice(0,max-1);
 const lastSpace=sliced.lastIndexOf(' ');
 return `${(lastSpace>80?sliced.slice(0,lastSpace):sliced).replace(/[.,;:\-–—]+$/,'')}…`;
}

export function buildStorefrontSeoPayload(store,{publicOrigin=DEFAULT_PUBLIC_ORIGIN,apiOrigin=DEFAULT_API_ORIGIN}={}){
 const cleanOrigin=String(publicOrigin||DEFAULT_PUBLIC_ORIGIN).replace(/\/+$/,'');
 const cleanApi=String(apiOrigin||DEFAULT_API_ORIGIN).replace(/\/+$/,'');
 const c=store.config||{};
 const slug=store.slug;
 const canonicalUrl=`${cleanOrigin}/pedir/${encodeURIComponent(slug)}`;
 const name=String(c.name||slug||'Loja').trim();
 const headline=String(c.headline||'').trim();
 const addressText=String(c.location?.address||'').trim();
 const parsedAddress=parseBrazilianAddress(addressText);
 const locality=[parsedAddress?.addressLocality,parsedAddress?.addressRegion].filter(Boolean).join(' - ');
 const phoneText=formatPhoneDisplay(c.contactPhone);
 const logoUrl=/^https?:\/\//i.test(String(c.logoUrl||''))?String(c.logoUrl).trim():'';
 const imageUrl=logoUrl||`${cleanOrigin}/bansir-icon.png`;

 const storeId=`${canonicalUrl}#store`;
 const webpageId=`${canonicalUrl}#webpage`;

 const products=(Array.isArray(store.products)?store.products:[]).filter(p=>p&&p.id&&p.name);
 const productHighlights=products.slice(0,4).map(p=>{
  const pricing=computeStorefrontProductOffers(p,c);
  const lowest=[pricing.pickupCents,pricing.deliverySingleCents].filter(v=>Number.isFinite(v)&&v>0);
  const priceLabel=lowest.length?` a partir de ${formatBrl(Math.min(...lowest))}`:'';
  return `${p.name}${priceLabel}`;
 });

 const title=locality&&!name.toLowerCase().includes(parsedAddress.addressLocality.toLowerCase())
  ?`${name} (${locality}) — Preços de Gás e Água | Peça online`
  :headline&&`${name} — ${headline}`.length<=68
   ?`${name} — ${headline}`
   :`${name} — Preços de Gás e Água | Peça online`;

 const rawDesc=String(c.description||'').trim();
 const genericDesc=/^escolha seus produtos e envie seu pedido para a loja\.?$/i.test(rawDesc);
 const autoDesc=[
  `${name}${locality?` em ${locality}`:''}.`,
  productHighlights.length?`Peça gás e água online: ${productHighlights.join(', ')}.`:'',
  addressText?`Endereço: ${addressText}.`:''
 ].filter(Boolean).join(' ');
 const description=summarizeDescription(genericDesc||!rawDesc?autoDesc:`${rawDesc} ${productHighlights.length?`Preços: ${productHighlights.join(', ')}.`:''}`,160);

 const openingHours=c.businessHours?.enabled&&Array.isArray(c.businessHours.days)
  ?c.businessHours.days
   .filter(d=>d&&d.enabled&&SCHEMA_DAYS[d.day]&&/^\d{2}:\d{2}$/.test(String(d.open||''))&&/^\d{2}:\d{2}$/.test(String(d.close||'')))
   .map(d=>({
    '@type':'OpeningHoursSpecification',
    dayOfWeek:`https://schema.org/${SCHEMA_DAYS[d.day]}`,
    opens:d.open,
    closes:d.close
   }))
  :[];

 const lat=Number(c.location?.latitude);
 const lng=Number(c.location?.longitude);
 const hasCoords=c.location?.latitude!==null&&c.location?.latitude!==undefined&&Number.isFinite(lat)&&Number.isFinite(lng);

 const returnPolicy={
  '@type':'MerchantReturnPolicy',
  applicableCountry:'BR',
  returnPolicyCategory:'https://schema.org/MerchantReturnFiniteReturnWindow',
  merchantReturnDays:7,
  returnMethod:'https://schema.org/ReturnInStore',
  returnFees:'https://schema.org/FreeReturn'
 };

 const sellerSummary={
  '@type':'LocalBusiness',
  '@id':storeId,
  name,
  url:canonicalUrl,
  ...(phoneText?{telephone:phoneText}:{}),
  ...(parsedAddress?{address:parsedAddress}:{})
 };

 const schemaProducts=products.map(p=>{
  const pricing=computeStorefrontProductOffers(p,c);
  const aliases=deriveProductAliases(p);
  const prodImg=resolveProductImageUrl(p,slug,cleanApi,imageUrl);
  const availability=p.available?'https://schema.org/InStock':'https://schema.org/OutOfStock';
  const productId=`${canonicalUrl}#product-${encodeURIComponent(p.id)}`;

  const descParts=[
   aliases.length?`Também buscado como: ${aliases.join(', ')}`:'',
   p.brand?`Marca: ${p.brand}`:'',
   pricing.allowPickup?`Retirada na loja (${name}): ${formatBrl(pricing.pickupCents)}`:'',
   pricing.deliveryNote||'',
   locality?`Atendimento em ${locality}`:'',
   p.gasDoPovo?'Elegível ao programa Gás do Povo':''
  ].filter(Boolean);

  const shippingDetails=pricing.allowDelivery&&pricing.shippingFeeCents!==null?{
   '@type':'OfferShippingDetails',
   shippingRate:{
    '@type':'MonetaryAmount',
    value:formatDecimalPrice(pricing.shippingFeeCents),
    currency:'BRL'
   },
   shippingDestination:{
    '@type':'DefinedRegion',
    addressCountry:'BR',
    ...(parsedAddress?.addressRegion?{addressRegion:parsedAddress.addressRegion}:{})
   },
   deliveryTime:{
    '@type':'ShippingDeliveryTime',
    handlingTime:{'@type':'QuantitativeValue',minValue:0,maxValue:0,unitCode:'DAY'},
    transitTime:{'@type':'QuantitativeValue',minValue:0,maxValue:0,unitCode:'DAY'}
   }
  }:undefined;

  const offer={
   '@type':'Offer',
   url:canonicalUrl,
   priceCurrency:'BRL',
   price:formatDecimalPrice(pricing.basePriceCents),
   availability,
   itemCondition:'https://schema.org/NewCondition',
   hasMerchantReturnPolicy:returnPolicy,
   ...(shippingDetails?{shippingDetails}:{}),
   seller:sellerSummary
  };

  return {
   '@type':'Product',
   '@id':productId,
   sku:String(p.id),
   name:String(p.name).trim(),
   ...(aliases.length?{alternateName:aliases}:{}),
   description:descParts.join(' · ')||`${p.name} disponível em ${name}.`,
   image:[prodImg],
   ...(p.brand?{brand:{'@type':'Brand',name:String(p.brand).trim()}}:{}),
   ...(p.category&&p.category!=='Sem categoria'?{category:String(p.category).trim()}:{}),
   offers:offer
  };
 });

 const deliveryMethods=[];
 if(c.shippingMode==='fixed'||(Array.isArray(c.zones)&&c.zones.length>0)){
  deliveryMethods.push('http://purl.org/goodrelations/v1#DeliveryModeOwnFleet');
 }
 if(c.allowPickup!==false){
  deliveryMethods.push('http://purl.org/goodrelations/v1#DeliveryModePickUp');
 }

 const allPricesCents=schemaProducts.map(p=>Math.round(Number(p.offers?.price||0)*100)).filter(v=>Number.isFinite(v)&&v>0);
 const priceRange=allPricesCents.length
  ?(Math.min(...allPricesCents)===Math.max(...allPricesCents)
    ?formatBrl(Math.min(...allPricesCents))
    :`${formatBrl(Math.min(...allPricesCents))} - ${formatBrl(Math.max(...allPricesCents))}`)
  :'';

 const localBusiness={
  '@type':'LocalBusiness',
  '@id':storeId,
  name,
  url:canonicalUrl,
  description,
  ...(priceRange?{priceRange}:{}),
  ...(logoUrl?{image:logoUrl,logo:logoUrl}:{image:imageUrl}),
  ...(phoneText?{telephone:phoneText}:{}),
  ...(parsedAddress?{address:parsedAddress}:{}),
  ...(locality?{areaServed:{'@type':'City',name:locality}}:{}),
  ...(hasCoords?{geo:{'@type':'GeoCoordinates',latitude:lat,longitude:lng}}:{}),
  ...(openingHours.length?{openingHoursSpecification:openingHours}:{}),
  potentialAction:{
   '@type':'OrderAction',
   target:{
    '@type':'EntryPoint',
    urlTemplate:canonicalUrl,
    inLanguage:'pt-BR',
    actionPlatform:[
     'http://schema.org/DesktopWebPlatform',
     'http://schema.org/MobileWebPlatform'
    ]
   },
   ...(deliveryMethods.length?{deliveryMethod:deliveryMethods}:{})
  },
  ...(schemaProducts.length?{
   hasOfferCatalog:{
    '@type':'OfferCatalog',
    name:`Catálogo e preços de ${name}`,
    itemListElement:schemaProducts.map(prod=>({
     '@type':'Offer',
     itemOffered:{'@id':prod['@id']},
     priceCurrency:prod.offers.priceCurrency,
     price:prod.offers.price,
     availability:prod.offers.availability,
     url:canonicalUrl
    }))
   }
  }:{})
 };

 const webPage={
  '@type':'WebPage',
  '@id':webpageId,
  url:canonicalUrl,
  name:title,
  description,
  inLanguage:'pt-BR',
  mainEntity:{'@id':storeId},
  about:{'@id':storeId}
 };

 return {
  title,
  description,
  canonicalUrl,
  imageUrl,
  name,
  headline,
  addressText,
  locality,
  phoneText,
  jsonLd:{
   '@context':'https://schema.org',
   '@graph':[localBusiness,webPage,...schemaProducts]
  }
 };
}

let spaAssetCache={tags:'',expiresAt:0,pending:null};
export function clearSpaAssetCache(){spaAssetCache={tags:'',expiresAt:0,pending:null};}

export function extractSpaAssetTags(indexHtml){
 const html=String(indexHtml||'');
 const matches=[
  ...html.matchAll(/<script\b[^>]*\bsrc="(\/assets\/[^"]+)"[^>]*><\/script>/gi),
  ...html.matchAll(/<link\b[^>]*\bhref="(\/assets\/[^"]+)"[^>]*>/gi)
 ];
 return matches.map(m=>m[0]).join('\n    ');
}

export async function resolveSpaAssetTags({publicOrigin=DEFAULT_PUBLIC_ORIGIN,fetchImpl=fetch,clock=()=>new Date()}={}){
 const now=clock().getTime();
 if(spaAssetCache.tags&&now<spaAssetCache.expiresAt)return spaAssetCache.tags;
 if(!spaAssetCache.pending){
  const url=`${String(publicOrigin||DEFAULT_PUBLIC_ORIGIN).replace(/\/+$/,'')}/index.html`;
  spaAssetCache.pending=fetchImpl(url,{signal:AbortSignal.timeout(4000),redirect:'error'})
   .then(r=>r.ok?r.text():'')
   .then(html=>{
    const tags=extractSpaAssetTags(html);
    if(tags)spaAssetCache={tags,expiresAt:clock().getTime()+300000,pending:null};
    else spaAssetCache={...spaAssetCache,pending:null};
    return tags;
   })
   .catch(()=>{spaAssetCache={...spaAssetCache,pending:null};return spaAssetCache.tags||'';});
 }
 return spaAssetCache.pending;
}

export function renderStorefrontSsrHtml(store,{publicOrigin=DEFAULT_PUBLIC_ORIGIN,apiOrigin=DEFAULT_API_ORIGIN,assetTags=''}={}){
 const indexable=isIndexableStorefront(store.slug,store.config);
 const seo=buildStorefrontSeoPayload(store,{publicOrigin,apiOrigin});
 const c=store.config||{};
 const cleanOrigin=String(publicOrigin||DEFAULT_PUBLIC_ORIGIN).replace(/\/+$/,'');
 const cleanApi=String(apiOrigin||DEFAULT_API_ORIGIN).replace(/\/+$/,'');
 const products=(Array.isArray(store.products)?store.products:[]).filter(p=>p&&p.id&&p.name);
 const themeColor=/^#[0-9a-fA-F]{6}$/.test(String(c.primaryColor||''))?c.primaryColor:'#061b3d';
 const robotsMeta=indexable?'index,follow,max-image-preview:large':'noindex,nofollow';

 const hoursHtml=c.businessHours?.enabled&&Array.isArray(c.businessHours.days)
  ?`<section aria-label="Horário de atendimento"><h2>Horário de atendimento</h2><ul>${[1,2,3,4,5,6,0].map(day=>{
   const row=c.businessHours.days.find(d=>d.day===day);
   return `<li><strong>${escapeHtml(DAY_LABELS_PT[day])}:</strong> ${row?.enabled?`${escapeHtml(row.open)} às ${escapeHtml(row.close)}`:'Fechado'}</li>`;
  }).join('')}</ul></section>`
  :'';

 const productsHtml=products.map(p=>{
  const pricing=computeStorefrontProductOffers(p,c);
  const aliases=deriveProductAliases(p);
  const imgUrl=resolveProductImageUrl(p,store.slug,cleanApi,seo.imageUrl);
  return `<article>
    ${imgUrl?`<img src="${escapeHtml(imgUrl)}" alt="${escapeHtml(p.name)}" loading="lazy" width="180" height="180" />`:''}
    <h3>${escapeHtml(p.name)}</h3>
    ${aliases.length?`<p>Também buscado como: ${escapeHtml(aliases.join(' · '))}</p>`:''}
    ${p.brand?`<p>Marca: ${escapeHtml(p.brand)}</p>`:''}
    <p>Loja: ${escapeHtml(seo.name)}${seo.addressText?` — ${escapeHtml(seo.addressText)}`:''}</p>
    <p>Disponibilidade: ${p.available?'Disponível em estoque':'Indisponível no momento'}</p>
    ${pricing.allowPickup?`<p><strong>Retirada na loja:</strong> ${escapeHtml(formatBrl(pricing.pickupCents))}</p>`:''}
    ${pricing.deliveryNote?`<p><strong>${escapeHtml(pricing.deliveryNote)}</strong></p>`:''}
    ${p.gasDoPovo?'<p>Programa Gás do Povo disponível</p>':''}
   </article>`;
 }).join('\n');

 return `<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="icon" type="image/png" href="/bansir-favicon.png" />
    <link rel="apple-touch-icon" href="/bansir-icon.png" />
    <meta name="apple-mobile-web-app-title" content="${escapeHtml(seo.name)}" />
    <link rel="manifest" href="/manifest.json" />
    <meta name="theme-color" content="${escapeHtml(themeColor)}" />
    <title>${escapeHtml(seo.title)}</title>
    <meta name="description" content="${escapeHtml(seo.description)}" />
    <meta name="robots" content="${robotsMeta}" />
    <link rel="canonical" href="${escapeHtml(seo.canonicalUrl)}" />
    <meta property="og:type" content="website" />
    <meta property="og:locale" content="pt_BR" />
    <meta property="og:site_name" content="${escapeHtml(seo.name)}" />
    <meta property="og:title" content="${escapeHtml(seo.title)}" />
    <meta property="og:description" content="${escapeHtml(seo.description)}" />
    <meta property="og:url" content="${escapeHtml(seo.canonicalUrl)}" />
    <meta property="og:image" content="${escapeHtml(seo.imageUrl)}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${escapeHtml(seo.title)}" />
    <meta name="twitter:description" content="${escapeHtml(seo.description)}" />
    <meta name="twitter:image" content="${escapeHtml(seo.imageUrl)}" />
    ${indexable?`<script id="storefront-schema-jsonld" type="application/ld+json">${escapeJsonLd(seo.jsonLd)}</script>`:''}
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,500;0,600;0,700;1,500&family=Plus+Jakarta+Sans:wght@300;400;500;600;700;800&display=swap" rel="stylesheet" />
    ${assetTags}
  </head>
  <body>
    <div id="root">
      <main style="max-width:960px;margin:0 auto;padding:24px;font-family:system-ui,-apple-system,sans-serif;color:#17243c;line-height:1.6">
        <header>
          <h1>${escapeHtml(`${seo.name}${seo.headline?` — ${seo.headline}`:' — Pedidos Online de Gás e Água'}`.slice(0,145))}</h1>
          <p>${escapeHtml(seo.description)}</p>
          ${seo.addressText?`<p><strong>Endereço:</strong> ${escapeHtml(seo.addressText)}</p>`:''}
          ${seo.phoneText?`<p><strong>WhatsApp / Telefone:</strong> <a href="https://wa.me/${escapeHtml(String(c.contactPhone||'').replace(/\D/g,''))}">${escapeHtml(seo.phoneText)}</a></p>`:''}
          ${c.deliveryRadiusKm?`<p><strong>Raio de entrega:</strong> até ${escapeHtml(c.deliveryRadiusKm)} km da loja</p>`:''}
        </header>
        <section aria-label="Produtos e preços">
          <h2>Catálogo de produtos e preços</h2>
          ${productsHtml||'<p>Consulte os produtos disponíveis no atendimento da loja.</p>'}
        </section>
        ${hoursHtml}
        <footer style="margin-top:32px;font-size:.9rem;color:#475569">
          <p>Faça seu pedido online em <a href="${escapeHtml(seo.canonicalUrl)}">${escapeHtml(seo.canonicalUrl)}</a> · Plataforma <a href="${escapeHtml(cleanOrigin)}">Bansir Gás e Água</a></p>
        </footer>
      </main>
    </div>
  </body>
</html>`;
}

export function renderStorefrontMerchantFeedXml(store,{publicOrigin=DEFAULT_PUBLIC_ORIGIN,apiOrigin=DEFAULT_API_ORIGIN}={}){
 const seo=buildStorefrontSeoPayload(store,{publicOrigin,apiOrigin});
 const c=store.config||{};
 const cleanApi=String(apiOrigin||DEFAULT_API_ORIGIN).replace(/\/+$/,'');
 const products=(Array.isArray(store.products)?store.products:[]).filter(p=>p&&p.id&&p.name);

 const itemsXml=products.map(p=>{
  const pricing=computeStorefrontProductOffers(p,c);
  const aliases=deriveProductAliases(p);
  const imgUrl=resolveProductImageUrl(p,store.slug,cleanApi,seo.imageUrl);
  const title=aliases.length?`${p.name} (${aliases.slice(0,2).join(' / ')})`:p.name;
  const desc=[
   `${p.name} em ${seo.name}${seo.locality?` (${seo.locality})`:''}.`,
   aliases.length?`Nomes adicionais: ${aliases.join(', ')}.`:'',
   pricing.allowPickup?`Retirada na loja: ${formatBrl(pricing.pickupCents)}.`:'',
   pricing.deliveryNote?`${pricing.deliveryNote}.`:'',
   seo.addressText?`Endereço: ${seo.addressText}.`:''
  ].filter(Boolean).join(' ');

  const shippingXml=pricing.allowDelivery&&pricing.shippingFeeCents!==null
   ?`\n      <g:shipping>\n        <g:country>BR</g:country>\n        <g:service>Entrega local</g:service>\n        <g:price>${formatDecimalPrice(pricing.shippingFeeCents)} BRL</g:price>\n      </g:shipping>`
   :'';

  return `    <item>
      <g:id>${escapeXml(p.id)}</g:id>
      <g:title>${escapeXml(title.slice(0,150))}</g:title>
      <g:description>${escapeXml(desc.slice(0,5000))}</g:description>
      <g:link>${escapeXml(seo.canonicalUrl)}?itens=${escapeXml(p.id)}:1</g:link>
      <g:image_link>${escapeXml(imgUrl)}</g:image_link>
      <g:availability>${p.available?'in_stock':'out_of_stock'}</g:availability>
      <g:price>${formatDecimalPrice(pricing.basePriceCents)} BRL</g:price>
      <g:condition>new</g:condition>
      ${p.brand?`<g:brand>${escapeXml(p.brand)}</g:brand>`:`<g:brand>${escapeXml(seo.name)}</g:brand>`}
      <g:identifier_exists>no</g:identifier_exists>
      <g:custom_label_0>${escapeXml(store.slug)}</g:custom_label_0>${shippingXml}
    </item>`;
 }).join('\n');

 return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>${escapeXml(seo.name)} — Catálogo de Produtos</title>
    <link>${escapeXml(seo.canonicalUrl)}</link>
    <description>${escapeXml(seo.description)}</description>
${itemsXml}
  </channel>
</rss>
`;
}

export async function loadPublicStorefrontCatalog(c,store,clock=()=>new Date()){
 const products=(await c.query(
  'SELECT id,name,price_cents,fulfillment_pricing,gas_do_povo,gas_do_povo_delivery,stock,unit,brand,category,image_id FROM bansir.products WHERE id=ANY($1::uuid[]) ORDER BY array_position($1::uuid[],id) NULLS LAST,name',
  [store.config.productIds||[]]
 )).rows;
 const day=pricingDay(store.config.timeZone,clock());
 const botPhone=(await c.query('SELECT bansir.storefront_bot_phone() AS phone')).rows[0]?.phone||null;
 return {
  slug:store.slug,
  botPhone,
  config:store.config,
  pricingDay:day,
  businessStatus:businessStatus(store.config,clock()),
  products:products.map(p=>({
   id:p.id,
   name:p.name,
   priceCents:Number(p.price_cents),
   ...productQuote(p,day),
   available:p.stock>0,
   unit:p.unit,
   brand:p.brand,
   category:p.category,
   imageId:p.image_id||null,
   imageUrl:p.image_id?`/api/v1/public/stores/${encodeURIComponent(store.slug)}/products/${p.id}/image`:''
  }))
 };
}

export async function publicStorefrontLlmsTxt(database,{publicOrigin=DEFAULT_PUBLIC_ORIGIN,clock=()=>new Date()}={}){
 const cleanOrigin=String(publicOrigin||DEFAULT_PUBLIC_ORIGIN).replace(/\/+$/,'');
 const c=await database.pool.connect();
 let discard;
 try{
  await c.query('BEGIN READ ONLY');
  await c.query('SET LOCAL ROLE bansir_storefront');
  const stores=(await c.query('SELECT tenant_id,establishment_id,slug,config FROM bansir.storefronts WHERE enabled ORDER BY slug LIMIT 500')).rows;
  const sections=[
   '# Bansir Gás e Água — Lojas e Catálogos Públicos',
   '',
   'Lista oficial de revendas de gás GLP e água mineral com pedidos online, endereços e preços atualizados.',
   ''
  ];
  for(const st of stores){
   if(!isIndexableStorefront(st.slug,st.config))continue;
   await c.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.establishment_id',$2,true),set_config('app.public_checkout','true',true)",[st.tenant_id,st.establishment_id]);
   const enabled=(await c.query('SELECT bansir.tenant_features() AS f')).rows[0]?.f?.orderLink===true;
   if(!enabled)continue;
   const products=(await c.query(
    'SELECT id,name,price_cents,fulfillment_pricing,gas_do_povo,gas_do_povo_delivery,stock,brand FROM bansir.products WHERE id=ANY($1::uuid[]) ORDER BY array_position($1::uuid[],id) NULLS LAST,name',
    [st.config?.productIds||[]]
   )).rows;
   const day=pricingDay(st.config?.timeZone,clock());
   const url=`${cleanOrigin}/pedir/${encodeURIComponent(st.slug)}`;
   const name=String(st.config?.name||st.slug).trim();
   const addr=String(st.config?.location?.address||'').trim();
   const phone=formatPhoneDisplay(st.config?.contactPhone);
   sections.push(`## ${name}`);
   sections.push(`- Página oficial de pedidos: ${url}`);
   if(addr)sections.push(`- Endereço: ${addr}`);
   if(phone)sections.push(`- WhatsApp / Telefone: ${phone}`);
   sections.push(`- Preços atualizados em: ${day.date}`);
   if(products.length){
    sections.push('- Produtos e preços:');
    for(const p of products){
     const q={...p,priceCents:Number(p.price_cents),...productQuote(p,day),available:p.stock>0};
     const offer=computeStorefrontProductOffers(q,st.config||{});
     const aliases=deriveProductAliases(q);
     const parts=[
      aliases.length?`Também buscado como: ${aliases.join(', ')}`:'',
      offer.allowPickup?`Retirada: ${formatBrl(offer.pickupCents)}`:'',
      offer.deliveryNote||'',
      q.available?'Disponível':'Indisponível'
     ].filter(Boolean);
     sections.push(`  - ${p.name}${p.brand?` (${p.brand})`:''}: ${parts.join(' | ')}`);
    }
   }
   sections.push('');
  }
  await c.query('COMMIT');
  return sections.join('\n');
 }catch(e){
  try{await c.query('ROLLBACK');}catch(rollback){discard=rollback;}
  throw e;
 }finally{
  c.release(discard);
 }
}
