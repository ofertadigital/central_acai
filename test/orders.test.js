import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const code=html.slice(html.indexOf('function orderDetails('),html.indexOf('function confirmOrder('));
const statusUrlCode=html.slice(html.indexOf('function pixStatusUrl('),html.indexOf('function checkPixStatus('));
function setup(){
 const context={orders:[],orderSeq:1000,renderOrders(){},cart:[{qty:1,name:'Açaí',unit:9.9}],cartTotal:()=>9.9,
 addressText:()=> 'Endereço de teste',deliveryType:'padrao',Date,PIX_API_URL:'https://example.test/api'};
 vm.createContext(context);vm.runInContext(statusUrlCode,context);vm.runInContext(code,context);return context;
}
test('pedido com cobrança criada aparece aguardando pagamento, não em preparo',()=>{
 const c=setup(),o=c.recordPixOrder({transactionId:'tx-1',status:'PENDING'},c.orderDetails());
 assert.equal(c.orders.length,1);assert.equal(c.orderStatusLabel(o),'Aguardando pagamento');assert.equal(o.pixPaid,false);
 assert.equal(o.total,9.9);assert.equal(o.items,'1× Açaí');
});
test('confirmação atualiza o mesmo pedido sem duplicar ou perder os itens originais',()=>{
 const c=setup(),o=c.recordPixOrder({transactionId:'tx-1'},c.orderDetails());c.cart=[];
 c.updatePixOrder('tx-1','COMPLETED');
 assert.equal(c.orders.length,1);assert.equal(c.orders[0],o);assert.equal(c.orderStatusLabel(o),'Em preparo');
 assert.equal(o.pixPaid,true);assert.equal(o.items,'1× Açaí');
 c.recordPixOrder({transactionId:'tx-1'},{});assert.equal(c.orders.length,1);
 c.updatePixOrder('tx-1','PENDING');assert.equal(o.pixPaid,true);
});
test('pagamento não concluído não é exibido como em preparo',()=>{
 const c=setup(),o=c.recordPixOrder({transactionId:'tx-1'},c.orderDetails());
 c.updatePixOrder('tx-1','FAILED');assert.equal(c.orderStatusLabel(o),'Pagamento não concluído');assert.equal(o.pixPaid,false);
});
test('abrir pedidos reconsulta o Pix pendente mesmo com tela de pagamento fechada',async()=>{
 const c=setup(),o=c.recordPixOrder({transactionId:'tx-1'},c.orderDetails());
 let requested; c.fetch=async url=>{requested=url;return {ok:true,json:async()=>({status:'COMPLETED'})}};
 c.refreshOrderPayments();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(requested,'https://example.test/api/pix/status?id=tx-1');assert.equal(o.pixPaid,true);
});
