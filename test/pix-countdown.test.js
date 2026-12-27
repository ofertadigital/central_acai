import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const code=html.slice(html.indexOf('function startPixCountdown('),html.indexOf('function checkPixStatus('));
function setup(){
 let now=Date.parse('2026-12-27T18:00:00Z'),tick;
 const nodes={};
 const context={Date:class extends Date {static now(){return now}},pixExpireTimer:null,
 $:id=>nodes[id]??=( {value:'pix-code',disabled:false,classList:{add(){},remove(){}},removeAttribute(){}}),
 setInterval:fn=>{tick=fn;return 1},clearInterval(){},setPixStatus(){} };
 vm.createContext(context);vm.runInContext(code,context);
 return {context,nodes,advance:ms=>{now+=ms;tick()}};
}
test('prazo da tela é cinco minutos e não cancela Pix bancário',()=>{
 const s=setup();s.context.startPixCountdown('2026-12-28T18:00:00Z');
 assert.match(s.nodes.pixExpires.innerHTML,/5:00/);
 s.advance(299000);assert.match(s.nodes.pixExpires.innerHTML,/0:01/);
 s.advance(1000);assert.match(s.nodes.pixExpires.innerHTML,/5 minutos nesta tela terminou/);
 assert.equal(s.nodes.pixCopy.disabled,true);assert.equal(s.nodes.pixCode.value,'');
 assert.match(s.nodes.pixQrEmpty.textContent,/não cancela a cobrança no banco/);
});
test('prazo do provedor mais curto não é estendido',()=>{
 const s=setup();s.context.startPixCountdown('2026-12-27T18:02:00Z');
 assert.match(s.nodes.pixExpires.innerHTML,/2:00/);s.advance(120000);
 assert.match(s.nodes.pixExpires.innerHTML,/prazo deste código/);
});
