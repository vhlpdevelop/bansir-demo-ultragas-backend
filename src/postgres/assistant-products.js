import {productQuote} from './product-pricing.js';

const normalize=value=>String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();

// Keep variants together so the assistant can distinguish refills from full containers.
// If a family has too many variants, the storefront is the safer selection surface.
export function frequentProducts(products){
 const families=[[],[]];
 for(const product of products){
  const name=normalize(product.name);
  if(/\b(?:agua|galao)\b/.test(name)&&/\b20\s*(?:l|lt|lts|litros?)\b/.test(name))families[0].push(product);
  else if(/\bp\s*[- ]?13\b/.test(name)||(/\b(?:glp|gas|botijao)\b/.test(name)&&/\b13\s*kg\b/.test(name)))families[1].push(product);
 }
 return families.filter(family=>family.length<=6).flat();
}

export function assistantCatalog(products){
 return products.length<=30?products:frequentProducts(products);
}

export function formatProductPriceLine(product,day,config,{benefit=false}={}){
 const money=value=>(value/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
 const q=productQuote(product,day);
 const pickup=Boolean(config.allowPickup);
 const delivery=config.allowDelivery!==false&&q.allowDelivery;
 if(!pickup&&!delivery)return null;
 const unitDeliveryCents=q.deliveryCents+(q.deliveryFeePerUnitCents??0);
 const orderShippingNote=q.deliveryFeePerUnitCents==null&&!q.deliveryIncluded
  ?(config.shippingMode==='fixed'
    ?((config.fixedShippingCents||0)>0?` + taxa de entrega ${money(config.fixedShippingCents)}`:'')
    :' + taxa conforme bairro')
  :'';
 if(!benefit&&pickup&&delivery&&q.pickupCents===unitDeliveryCents&&!orderShippingNote){
  return `${product.name} — ${money(q.pickupCents)}`;
 }
 if(delivery&&q.singleUnitSupplementCents){
  const tiers=`entrega de 1: ${money(unitDeliveryCents+q.singleUnitSupplementCents)}; a partir de 2: ${money(unitDeliveryCents)} cada`;
  return `${product.name} — ${pickup?'retirada '+money(q.pickupCents)+' / ':''}${tiers}`;
 }
 const prices=[
  pickup?`retirada ${money(q.pickupCents)}`:'',
  delivery?`entrega ${money(unitDeliveryCents)}${orderShippingNote}`:''
 ].filter(Boolean);
 return `${product.name} — ${prices.join(' / ')}`;
}
