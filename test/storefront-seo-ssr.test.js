import test from 'node:test';
import assert from 'node:assert/strict';
import {
 buildStorefrontSeoPayload,
 computeStorefrontProductOffers,
 deriveProductAliases,
 extractSpaAssetTags,
 isIndexableStorefront,
 parseBrazilianAddress,
 renderStorefrontMerchantFeedXml,
 renderStorefrontSsrHtml
} from '../src/postgres/storefront-seo-ssr.js';

const sampleStore={
 slug:'aguapurabonito',
 config:{
  name:'Água Pura & Cia - Bonito MS',
  headline:'Seu gás e sua água, sem complicação.',
  description:'Escolha seus produtos e envie seu pedido para a loja.',
  contactPhone:'5567992682899',
  primaryColor:'#FDB813',
  shippingMode:'fixed',
  fixedShippingCents:0,
  allowPickup:true,
  deliveryRadiusKm:3,
  location:{
   address:'R. 24 de Fevereiro, 2184 - Centro, Bonito - MS, 79290-000',
   latitude:-21.128,
   longitude:-56.481
  },
  businessHours:{
   enabled:true,
   days:[
    {day:0,open:'08:00',close:'18:00',enabled:false},
    {day:1,open:'07:00',close:'18:00',enabled:true}
   ]
  }
 },
 products:[
  {
   id:'cc70d514-e699-41fc-9673-f4bd17beb80b',
   name:'GALÃO 20L AGUA MINERAL',
   brand:'PIRACEMA',
   category:'PIRACEMA',
   priceCents:1200,
   pickupCents:1200,
   deliveryCents:1200,
   deliveryFeePerUnitCents:200,
   singleUnitSupplementCents:100,
   deliveryIncluded:false,
   allowDelivery:true,
   available:true,
   imageId:'img-water-1',
   imageUrl:'/api/v1/public/stores/aguapurabonito/products/cc70d514-e699-41fc-9673-f4bd17beb80b/image'
  },
  {
   id:'f3f0b5f2-8482-4b0e-ba13-136f75f75c0c',
   name:'GLP 20KG RECARGA',
   brand:'Supergás Bras',
   category:'Sem categoria',
   priceCents:24200,
   pickupCents:24200,
   deliveryCents:24200,
   deliveryFeePerUnitCents:0,
   singleUnitSupplementCents:0,
   deliveryIncluded:false,
   allowDelivery:true,
   available:true,
   imageId:null,
   imageUrl:''
  }
 ]
};

test('parseBrazilianAddress and deriveProductAliases enrich local search terms cleanly',()=>{
 const addr=parseBrazilianAddress('R. 24 de Fevereiro, 2184 - Centro, Bonito - MS, 79290-000');
 assert.equal(addr.addressLocality,'Bonito');
 assert.equal(addr.addressRegion,'MS');
 assert.equal(addr.postalCode,'79290-000');

 const waterAliases=deriveProductAliases(sampleStore.products[0]);
 assert.ok(waterAliases.includes('Água'));
 assert.ok(waterAliases.includes('Água mineral 20L'));

 const gasAliases=deriveProductAliases({name:'GÁS GLP 13KG RECARGA',gasDoPovo:true});
 assert.ok(gasAliases.includes('Gás de cozinha'));
 assert.ok(gasAliases.includes('Gás do Povo'));

 const p20Aliases=deriveProductAliases(sampleStore.products[1]);
 assert.ok(p20Aliases.includes('Gás para empilhadeira 20kg'));
});

test('computeStorefrontProductOffers includes per-unit delivery fee and single-unit supplement',()=>{
 const water=computeStorefrontProductOffers(sampleStore.products[0],sampleStore.config);
 assert.equal(water.pickupCents,1200);
 assert.equal(water.shippingFeeCents,300);
 assert.equal(water.deliverySingleCents,1500);
 assert.equal(water.deliveryMultiCents,1400);
});

test('buildStorefrontSeoPayload produces Google-compliant Product Offers, seller details, OrderAction and valid OfferCatalog',()=>{
 const seo=buildStorefrontSeoPayload(sampleStore);
 const graph=seo.jsonLd['@graph'];
 const store=graph.find(n=>n['@type']==='LocalBusiness');
 const water=graph.find(n=>n['@type']==='Product'&&n.name==='GALÃO 20L AGUA MINERAL');
 const p20=graph.find(n=>n['@type']==='Product'&&n.name==='GLP 20KG RECARGA');

 assert.equal(store.potentialAction['@type'],'OrderAction');
 assert.match(store.priceRange,/12,00.*242,00/);
 assert.equal(store.hasOfferCatalog.itemListElement[0]['@type'],'Offer');
 assert.equal(store.hasOfferCatalog.itemListElement[0].itemOffered['@id'],water['@id']);

 assert.equal(water.image[0],'https://api-gas.bansir.com.br/api/v1/public/stores/aguapurabonito/products/cc70d514-e699-41fc-9673-f4bd17beb80b/image?v=img-water-1');
 assert.equal(water.offers['@type'],'Offer');
 assert.equal(water.offers.price,'12.00');
 assert.equal(water.offers.shippingDetails.shippingRate.value,'3.00');
 assert.equal(water.offers.hasMerchantReturnPolicy.applicableCountry,'BR');
 assert.equal(water.offers.seller.name,'Água Pura & Cia - Bonito MS');
 assert.ok(water.alternateName.includes('Água'));

 // Image-less product falls back to store image so Merchant Listings never flags missing image
 assert.equal(p20.image[0],'https://gas.bansir.com.br/bansir-icon.png');
 assert.equal(p20.offers['@type'],'Offer');
 assert.equal(p20.offers.price,'242.00');
 assert.equal(p20.category,undefined);
});

test('renderStorefrontSsrHtml avoids duplicate Microdata and escapes HTML cleanly',()=>{
 const tags=extractSpaAssetTags('<script type="module" crossorigin src="/assets/index-ABC.js"></script><link rel="stylesheet" crossorigin href="/assets/index-DEF.css">');
 const html=renderStorefrontSsrHtml({
  ...sampleStore,
  config:{...sampleStore.config,headline:'<script>alert(1)</script> Gás rápido'}
 },{assetTags:tags});

 assert.match(html,/GALÃO 20L AGUA MINERAL/);
 assert.match(html,/Também buscado como: Água/);
 assert.match(html,/12,00/);
 assert.match(html,/15,00/);
 assert.match(html,/application\/ld\+json/);
 assert.match(html,/\/assets\/index-ABC\.js/);
 assert.doesNotMatch(html,/itemtype="https:\/\/schema\.org\/Product"/);
 assert.doesNotMatch(html,/<script>alert\(1\)<\/script>/);
});

test('renderStorefrontMerchantFeedXml outputs valid Google Merchant Center RSS feed',()=>{
 const xml=renderStorefrontMerchantFeedXml(sampleStore);
 assert.match(xml,/xmlns:g="http:\/\/base\.google\.com\/ns\/1\.0"/);
 assert.match(xml,/<g:title>GALÃO 20L AGUA MINERAL \(Água \/ Água mineral 20L\)<\/g:title>/);
 assert.match(xml,/<g:price>12\.00 BRL<\/g:price>/);
 assert.match(xml,/<g:price>3\.00 BRL<\/g:price>/);
 assert.match(xml,/<g:availability>in_stock<\/g:availability>/);
});

test('isIndexableStorefront blocks homologation and demo storefronts from indexing',()=>{
 assert.equal(isIndexableStorefront('aguapurabonito',{name:'Agua Pura - Bonito MS'}),true);
 assert.equal(isIndexableStorefront('bansir-homologacao-meta',{name:'Ultragás — Demonstração Bansir'}),false);
 assert.equal(isIndexableStorefront('loja-teste',{name:'Minha Loja'}),false);

 const demoHtml=renderStorefrontSsrHtml({
  ...sampleStore,
  slug:'bansir-homologacao-meta',
  config:{...sampleStore.config,name:'Ultragás — Demonstração Bansir'}
 });
 assert.match(demoHtml,/content="noindex,nofollow"/);
 assert.doesNotMatch(demoHtml,/storefront-schema-jsonld/);
});
