import test from 'node:test';
import assert from 'node:assert/strict';
import {
 buildStorefrontSeoPayload,
 computeStorefrontProductOffers,
 extractSpaAssetTags,
 parseBrazilianAddress,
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

test('parseBrazilianAddress extracts city, UF and CEP cleanly',()=>{
 const addr=parseBrazilianAddress('R. 24 de Fevereiro, 2184 - Centro, Bonito - MS, 79290-000');
 assert.equal(addr.addressLocality,'Bonito');
 assert.equal(addr.addressRegion,'MS');
 assert.equal(addr.postalCode,'79290-000');
 assert.equal(addr.addressCountry,'BR');
});

test('computeStorefrontProductOffers includes per-unit delivery fee and single-unit supplement',()=>{
 const water=computeStorefrontProductOffers(sampleStore.products[0],sampleStore.config);
 assert.equal(water.pickupCents,1200);
 assert.equal(water.deliverySingleCents,1500);
 assert.equal(water.deliveryMultiCents,1400);
 assert.match(water.deliveryNote,/15,00/);
 assert.match(water.deliveryNote,/14,00/);
});

test('buildStorefrontSeoPayload builds AggregateOffer with api-gas image URLs and single Offer when equal',()=>{
 const seo=buildStorefrontSeoPayload(sampleStore);
 const graph=seo.jsonLd['@graph'];
 const water=graph.find(n=>n['@type']==='Product'&&n.name==='GALÃO 20L AGUA MINERAL');
 const p20=graph.find(n=>n['@type']==='Product'&&n.name==='GLP 20KG RECARGA');

 assert.equal(water.image,'https://api-gas.bansir.com.br/api/v1/public/stores/aguapurabonito/products/cc70d514-e699-41fc-9673-f4bd17beb80b/image?v=img-water-1');
 assert.equal(water.offers['@type'],'AggregateOffer');
 assert.equal(water.offers.lowPrice,'12.00');
 assert.equal(water.offers.highPrice,'15.00');
 assert.equal(water.offers.offers.length,2);

 assert.equal(p20.offers['@type'],'Offer');
 assert.equal(p20.offers.price,'242.00');
 assert.equal(p20.category,undefined);
 assert.match(seo.description,/GALÃO 20L AGUA MINERAL/);
 assert.match(seo.description,/12,00/);
});

test('renderStorefrontSsrHtml renders visible product catalog, prices, escaped JSON-LD and SPA asset tags',()=>{
 const tags=extractSpaAssetTags('<script type="module" crossorigin src="/assets/index-ABC.js"></script><link rel="stylesheet" crossorigin href="/assets/index-DEF.css">');
 const html=renderStorefrontSsrHtml({
  ...sampleStore,
  config:{...sampleStore.config,headline:'<script>alert(1)</script> Gás rápido'}
 },{assetTags:tags});

 assert.match(html,/GALÃO 20L AGUA MINERAL/);
 assert.match(html,/12,00/);
 assert.match(html,/15,00/);
 assert.match(html,/242,00/);
 assert.match(html,/application\/ld\+json/);
 assert.match(html,/\/assets\/index-ABC\.js/);
 assert.doesNotMatch(html,/<script>alert\(1\)<\/script>/);
});
