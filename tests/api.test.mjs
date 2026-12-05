import { test } from 'node:test';
import assert from 'node:assert/strict';
import Stripe from 'stripe';
import { cart,delivery,checkoutParameters,billingCustomerParameters,makeCommerce } from '../supabase/functions/_shared/commerce.mjs';
import { makeWebhook } from '../supabase/functions/_shared/webhook.mjs';
const id='20000000-0000-4000-8000-000000000001';
const request=(body,headers={})=>new Request('https://api.example/store-api',{method:'POST',headers:{apikey:'public-key',...headers},body:JSON.stringify(body)});
test('cart and address normalization reject malformed data and discard prices',()=>{
  assert.deepEqual(cart([{variant_id:id,quantity:2,price_minor:1,discount:9999}]),[{variant_id:id,quantity:2}]);
  for(const quantity of [0,-1,1.5,11,'2'])assert.throws(()=>cart([{variant_id:id,quantity}]));
  assert.throws(()=>cart([{variant_id:id,quantity:1},{variant_id:id,quantity:1}]));
  assert.throws(()=>delivery({line1:'X',city:'Y',region:'Z',country:'MY',postal_code:'abc'}));
});
test('Stripe parameters use the stored snapshot, configured origin and integer MYR amounts',()=>{
  const order={id,email:'test@example.com',shipping_name:'Test delivery',shipping_minor:800,tax_mode:'inclusive',created_at:'2026-10-06T00:00:00Z'};
  const params=checkoutParameters(order,[{name:'Tee',size:'M',color:'Onyx',quantity:2,unit_price_minor:14900}],'https://tsuyo.example');
  assert.equal(params.line_items[0].price_data.unit_amount,14900);assert.equal(params.line_items[0].quantity,2);
  assert.equal(params.payment_method_types,undefined);assert.deepEqual(params.adaptive_pricing,{enabled:false});assert.equal(params.shipping_options[0].shipping_rate_data.fixed_amount.amount,800);
  assert.equal(params.success_url,`https://tsuyo.example/checkout/complete?order=${id}`);
  const customer=billingCustomerParameters({...order,recipient:'Test Customer',shipping_address:{line1:'1 Test Street',city:'Test City',region:'Selangor',country:'MY',postal_code:'50000'}});
  assert.equal(customer.shipping.address.state,'Selangor');assert.equal(customer.shipping.address.country,'MY');
  const snapshot=checkoutParameters(order,[],'https://tsuyo.example',null,'cus_fixture');assert.equal(snapshot.customer,'cus_fixture');assert.equal(snapshot.customer_email,undefined);
});
test('staff authorization ignores user-editable metadata; public clients cannot call admin actions',async()=>{
  let writes=0;
  const commerce=makeCommerce({storeURL:'https://tsuyo.example',publishableKey:'public-key',stripe:null,
    db:{rpc(){writes++;throw new Error('Unexpected write');}},auth:{auth:{getUser:async()=>({data:{user:{id,user_metadata:{admin:true,role:'owner'}}},error:null})}},
    scopedClient:()=>({rpc:async()=>({data:false,error:null})})});
  assert.equal((await commerce.handle(request({action:'admin.overview'}))).status,401);
  assert.equal((await commerce.handle(request({action:'admin.stock',variant_id:id,delta:999,reason:'Forged role'},{Authorization:'Bearer forged-metadata'}))).status,403);
  assert.equal(writes,0);
  assert.equal((await commerce.handle(request({action:'quote',items:[]}))).status,400);
  assert.equal((await commerce.handle(request({action:'checkout'}))).status,503);
  assert.equal((await commerce.handle(request({action:'newsletter',email:'test@example.com',consent:false}))).status,400);
  assert.equal((await commerce.handle(request({action:'quote'},{Origin:'https://evil.example'}))).status,403);
  assert.equal((await commerce.handle(request({action:'quote',unused:'a'.repeat(40000)}))).status,413);
});
test('rate limits key on the caller IP and newsletter never re-subscribes',async()=>{
  const {hash}=await import('../supabase/functions/_shared/commerce.mjs');
  const keys=[];let upsertOptions;
  const db={rpc:async(name,args)=>{if(name==='store_rate_limit')keys.push(args.p_key);return {data:name==='store_rate_limit'?true:{},error:null};},
    from:()=>({upsert:async(_row,options)=>{upsertOptions=options;return {data:null,error:null};}})};
  const commerce=makeCommerce({storeURL:'https://tsuyo.example',publishableKey:'public-key',db});
  const items=[{variant_id:id,quantity:1}],ip={'cf-connecting-ip':'203.0.113.7'};
  await commerce.handle(request({action:'quote',items,country:'MY',region:'Selangor'},ip));
  await commerce.handle(request({action:'quote',items:[{variant_id:id,quantity:2}],country:'SG',region:'Central'},ip));
  assert.equal(keys[0],keys[1],'varying bag or country must not reset the counter');
  assert.equal(keys[0],await hash('quote:203.0.113.7'));
  await commerce.handle(request({action:'quote',items,country:'MY',region:'Selangor',coupon:'GUESS'},ip));
  assert.ok(keys.includes(await hash('coupon:203.0.113.7')));
  assert.equal((await commerce.handle(request({action:'newsletter',email:'test@example.com',consent:true}))).status,200);
  assert.equal(upsertOptions.ignoreDuplicates,true);
});
test('webhook verifies the raw-body signature, ignores unrelated sessions and retries failed writes',async()=>{
  const stripe=new Stripe('sk_test_local_fixture_only');const secret='whsec_local_fixture_only';let settled=0;
  const commerce={settle:async()=>{settled++;}};
  let handler=makeWebhook({stripe,secret,cryptoProvider:Stripe.createSubtleCryptoProvider(),commerce,db:{}});
  const payload=JSON.stringify({id:'evt_test',livemode:false,type:'checkout.session.completed',data:{object:{id:'cs_test',metadata:{order_id:id},payment_status:'paid'}}});
  const signed=value=>new Request('https://api.example/stripe-webhook',{method:'POST',headers:{'stripe-signature':stripe.webhooks.generateTestHeaderString({payload:value,secret})},body:value});
  assert.equal((await handler(new Request('https://api.example/stripe-webhook',{method:'POST',body:payload}))).status,400);assert.equal(settled,0);
  assert.equal((await handler(signed(payload))).status,200);assert.equal(settled,1);
  const unrelated=JSON.stringify({id:'evt_other',type:'checkout.session.completed',data:{object:{metadata:{}}}});
  assert.equal((await handler(signed(unrelated))).status,200);assert.equal(settled,1);
  const strict=makeWebhook({stripe,secret,cryptoProvider:Stripe.createSubtleCryptoProvider(),commerce,db:{},expectedLiveMode:false});
  const live=payload.replace('"livemode":false','"livemode":true');assert.equal((await strict(signed(live))).status,400);
  handler=makeWebhook({stripe,secret,cryptoProvider:Stripe.createSubtleCryptoProvider(),commerce:{settle:async()=>{throw new Error('Unavailable');}},db:{}});
  assert.equal((await handler(signed(payload))).status,500);
});


test('sandbox admin actions require verified staff before contacting Stripe',async()=>{
  let calls=0;
  const commerce=makeCommerce({storeURL:'https://tsuyo.example',publishableKey:'public-key',payments:{connection(){calls++;}},db:{},auth:{}});
  for(const action of ['admin.payments','admin.test-checkout','admin.test-result']) assert.equal((await commerce.handle(request({action}))).status,401);
  assert.equal(calls,0);
});


test('incorrect Stripe account is rejected before any stock reservation',async()=>{
 let writes=0;
 const commerce=makeCommerce({storeURL:'https://tsuyo.example',publishableKey:'public-key',stripe:{},webhookConfigured:true,payments:{connection:async()=>({connected:false})},db:{rpc(){writes++;}}});
 assert.equal((await commerce.handle(request({action:'checkout'}))).status,409);assert.equal(writes,0);
});
test('payment settlement rejects a live session in a test store before database writes',async()=>{
 let writes=0;
 const commerce=makeCommerce({storeURL:'https://tsuyo.example',publishableKey:'public-key',paymentMode:'test',db:{rpc(){writes++;}}});
 await assert.rejects(commerce.settle({livemode:true,metadata:{order_id:id},payment_status:'paid'},'evt_mode'),/mode does not match/);assert.equal(writes,0);
});
