const R=['3','4','5','6','7','8','9','10','J','Q','K','A','2','小王','大王'];
const N=['你','左家','右家'],T={one:'单张',pair:'对子',trio:'三张',threeOne:'三带一',threeTwo:'三带对',run:'顺子',pairs:'连对',plane:'飞机',wings:'飞机带单',feathers:'飞机带对',bomb:'炸弹',rocket:'王炸'};
const A={table:'77f6bfe7-6c99-4ba3-bd8e-43ddb44de5f2',back:'50edfe76-fd67-441e-9f6a-08165caad3e0',left:'38f72919-7d0a-4f67-b5e0-bc44b413c016',right:'c3a2c481-be80-44a1-b3c5-17c1cb1af486'};
const pitch=-Math.atan2(8,9),camera={x:0,y:8,z:9,yaw:0,pitch,fov:48},F=Math.tan(camera.fov*Math.PI/360),cp=Math.cos(pitch),sp=Math.sin(pitch);
let G,W,H,seed,mx,my,old;
function rank(id){return id<52?id>>2:id-39;}
function counts(cards){const h=Array(15).fill(0);for(const id of cards)h[rank(id)]++;return h;}
function shape(h){
  const rs=[];let n=0;for(let i=0;i<15;i++)if(h[i]){n+=h[i];rs.push(i);}if(!n)return null;
  const m=rs[rs.length-1],make=(t,r=m)=>({t,r,n});
  if(n===2&&h[13]&&h[14])return make('rocket');
  if(rs.length===1)return make(['','one','pair','trio','bomb'][n]);
  if(n===4||n===5){const b=rs.find(i=>h[i]===3);if(b!==undefined&&rs.length===2)return make(n===4?'threeOne':'threeTwo',b);}
  if(m<=11&&m-rs[0]+1===rs.length){
    if(n>=5&&n===rs.length)return make('run');
    if(rs.length>=3&&rs.every(i=>h[i]===2))return make('pairs');
  }
  for(const [t,unit] of [['plane',3],['wings',4],['feathers',5]]){
    const k=n/unit;if(k<2||k%1)continue;
    for(let hi=11;hi>=k-1;hi--){
      const lo=hi-k+1;let ok=true;
      for(let i=lo;i<=hi;i++)if(h[i]!==3){ok=false;break;}
      if(ok&&(unit!==5||rs.every(i=>(i>=lo&&i<=hi)||h[i]===2)))return make(t,hi);
    }
  }
  return null;
}
function beats(a,b){if(!a)return false;if(!b)return true;if(b.t==='rocket')return false;if(a.t==='rocket')return true;if(a.t==='bomb')return b.t!=='bomb'||a.r>b.r;return a.t===b.t&&a.n===b.n&&a.r>b.r;}
function random(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;}
function deal(){
  const deck=Array.from({length:54},(_,i)=>i);for(let i=53;i>0;i--){const j=Math.floor(random()*(i+1));[deck[i],deck[j]]=[deck[j],deck[i]];}
  G={hands:[0,1,2].map(i=>deck.slice(i*17,i*17+17).sort((a,b)=>a-b)),bottom:deck.slice(51).sort((a,b)=>a-b),land:-1,bid:-1,turn:0,stage:'bid',status:'playing',last:null,passes:0,timer:0,selected:new Set(),focus:0,keyFocus:false,note:'',bids:[]};
}
function bid(yes){
  const p=G.turn;G.bids[p]=yes;if(yes)G.bid=p;
  if(p<2){G.turn++;G.timer=.64;return;}
  if(G.bid<0){G.stage='redeal';G.timer=1.25;G.note='无人抢地主，重新发牌';return;}
  G.land=G.bid;G.hands[G.land].push(...G.bottom);G.hands[G.land].sort((a,b)=>a-b);G.turn=G.land;G.stage='play';G.timer=.82;G.note=N[G.land]+'是地主，先出牌';
}
function wantsBid(p){const h=counts(G.hands[p]);return h[14]*2.6+h[13]*1.8+h[12]*1.15+h.slice(0,13).filter(x=>x===4).length*2.8>=3.3;}
function advance(p){G.turn=(p+1)%3;G.timer=.72;}
function pass(p){
  if(!G.last)return;
  G.note=N[p]+'过牌';G.passes++;if(p===0)G.selected.clear();
  if(G.passes===2){G.turn=G.last.p;G.last=null;G.passes=0;G.timer=.82;G.note=N[G.turn]+'重新领出';}else advance(p);
}
function play(p,cards,s){
  const used=new Set(cards);G.hands[p]=G.hands[p].filter(id=>!used.has(id));G.last={p,cards:cards.slice().sort((a,b)=>a-b),s};G.passes=0;G.note='';
  if(p===0){G.selected.clear();G.focus=Math.max(0,Math.min(G.focus,G.hands[0].length-1));}
  if(!G.hands[p].length){const landWon=p===G.land;G.status=landWon===(G.land===0)?'won':'lost';G.stage='end';G.note=(landWon?'地主':'农民')+'获胜 · '+N[p]+'先出完';}else advance(p);
}
function submit(){const cards=Array.from(G.selected),s=shape(counts(cards));if(!s){G.note=cards.length?'所选牌不构成支持的牌型':'请先选择手牌';return;}if(!beats(s,G.last&&G.last.s)){G.note='压不过：须同型同张数且更大，或用炸弹／王炸';return;}play(0,cards,s);}
function computer(p){
  const hand=G.hands[p],h=counts(hand),prev=G.last&&G.last.s,all=shape(h);
  if(beats(all,prev)){play(p,hand,all);return;}
  if(G.last&&p!==G.land&&G.last.p!==G.land){pass(p);return;}
  const urgent=p===G.land?G.hands.some((a,i)=>i!==p&&a.length<=2):G.hands[G.land].length<=2;
  const v=Array(15).fill(0);let best=null,bestScore=Infinity;
  function offer(){
    const s=shape(v);if(!beats(s,prev))return;
    const power=s.t==='bomb'||s.t==='rocket';if(prev&&power&&!urgent)return;
    let broken=0,sum=0;for(let i=0;i<15;i++){if(h[i]===4&&v[i]&&!(s.t==='bomb'&&v[i]===4))broken++;sum+=v[i]*i;}
    if(h[13]&&h[14]&&(v[13]||v[14])&&s.t!=='rocket')broken++;
    const score=(power?9000+(s.t==='rocket'?1000:0):0)+broken*550+(prev?0:-s.n*32)+s.r*2+sum*.025;
    if(score<bestScore){bestScore=score;best={s,v:v.slice()};}
  }
  for(let i=0;i<15;i++){
    for(let n=1;n<=h[i];n++){v[i]=n;offer();}
    if(h[i]>=3){v[i]=3;for(let j=0;j<15;j++)if(i!==j&&h[j]){v[j]=1;offer();if(h[j]>=2){v[j]=2;offer();}v[j]=0;}}
    v[i]=0;
  }
  if(h[13]&&h[14]){v[13]=v[14]=1;offer();v[13]=v[14]=0;}
  function wings(at,left,pair,lo,hi){
    if(!left){offer();return;}
    for(let j=at;j<15;j++)if(j<lo||j>hi){const top=pair?(h[j]>=2?1:0):Math.min(h[j],left);for(let k=1;k<=top;k++){v[j]=pair?2:k;wings(j+1,left-k,pair,lo,hi);}v[j]=0;}
  }
  for(const [mult,min] of [[1,5],[2,3],[3,2]])for(let lo=0;lo+min<=12;lo++){
    for(let hi=lo;hi<12&&h[hi]>=mult;hi++){
      v[hi]=mult;const k=hi-lo+1;if(k<min)continue;offer();
      if(mult===3){if(hand.length>=4*k)wings(0,k,false,lo,hi);if(hand.length>=5*k)wings(0,k,true,lo,hi);}
    }
    v.fill(0);
  }
  if(best){const need=best.v;play(p,hand.filter(id=>{const i=rank(id);if(!need[i])return false;need[i]--;return true;}),best.s);}else if(prev)pass(p);
}
const strokes={
 '2':[[0,0,1,0],[1,0,1,.26],[1,.26,0,1],[0,1,1,1]],
 '3':[[0,0,1,0],[1,0,1,1],[.14,.50,1,.50],[0,1,1,1]],
 '4':[[0,0,0,.56],[0,.56,1,.56],[1,0,1,1]],
 '5':[[0,0,1,0],[0,0,0,.47],[0,.47,1,1,.9],[0,.60,.81,.87,1]],
 '6':[[0,.46,1,1,.9],[.19,.60,.81,.86,1],[0,0,0,.65],[0,0,1,0]],
 '7':[[0,0,1,0],[1,0,.23,1]],
 '8':[[0,0,1,1,.9],[.19,.14,.81,.42,1],[.19,.57,.81,.86,1]],
 '9':[[0,0,1,.53,.9],[.19,.13,.81,.39,1],[1,.30,1,1],[0,1,1,1]],
 '10':[[.10,0,.10,1],[.40,0,1,1,.9],[.54,.15,.86,.85,1]],
 J:[[.30,0,1,0],[.83,0,.83,1],[.83,1,.16,1],[.16,1,0,.74]],
 Q:[[0,0,.89,.89,.9],[.17,.14,.72,.75,1],[.51,.61,1,1]],
 K:[[0,0,0,1],[0,.55,1,0],[.26,.41,1,1]],
 A:[[0,1,.5,0],[.5,0,1,1],[.21,.64,.79,.64]],
 '小王':[[.5,0,.5,.43],[.5,.43,.29,.43],[.25,.11,0,.34],[.75,.11,1,.34],[.03,.59,.97,1,.9],[.16,.69,.84,.76,1],[.16,.84,.84,.91,1],[.5,.59,.5,1]],
 '大王':[[.03,.14,.97,.14],[.53,0,.46,.23],[.46,.23,.01,.43],[.49,.19,1,.43],[.03,.59,.97,1,.9],[.16,.69,.84,.76,1],[.16,.84,.84,.91,1],[.5,.59,.5,1]]
};
// Button labels are drawn on the physical controls as well as in the HUD.
const glyph={
 B:[[0,0,0,10],[0,0,8,0],[0,5,8,5],[0,10,8,10],[8,0,10,2.5],[10,2.5,8,5],[8,5,10,7.5],[10,7.5,8,10]],
 i:[[0,0,0,.6],[0,3.4,0,10]],
 d:[[10,0,10,10],[0,3.4,10,10,1],[2,4.6,8,8.8,2]],
 N:[[0,0,0,10],[0,0,10,10],[10,0,10,10]],
 o:[[0,3.4,10,10,1],[2,4.6,8,8.8,2]],
 P:[[0,0,0,10],[0,0,8,0],[8,0,10,2.8],[10,2.8,8,5.6],[0,5.6,8,5.6]],
 l:[[0,0,0,10]],
 a:[[0,3.4,10,3.4],[10,3.4,10,10],[0,6.5,10,10,1],[2,7.5,8,8.9,2]],
 y:[[0,3.4,5,8.6],[10,3.4,2,11.5]],
 s:[[0,3.4,10,3.4],[0,3.4,0,6.7],[0,6.7,10,6.7],[10,6.7,10,10],[0,10,10,10]],
 ' ':[],
 '再':[[0,1,10,1],[1,10,1,3],[1,3,9,3],[9,3,9,10],[1,5.5,9,5.5],[5,1,5,8],[0,8,10,8]],
 '来':[[1,2,9,2],[0,5,10,5],[5,0,5,10],[2,3,3,5],[8,3,7,5],[5,5,0,9],[5,5,10,9]]
};
const glyphWidth={i:0,l:0,' ':4};
const ink=['#171E29','#AA183C','#232E5D','#BA3025','#25273A','#BD212E'];
const paper=['#FFF9E4','#FFF1F3','#EBF2FF','#FFF0E2','#EBEAFA','#FFEAB9'];
const chosen=['#FFED9F','#FFE0A0','#FFEFBA','#FFDA96','#E8D5FF','#FFD57B'];
const suitName=['♣','♥','♠','♦'];
function suit(id){return id<52?id%4:id-48;}
function face(id){return R[rank(id)]+(id<52?suitName[suit(id)]:'');}
function handSlots(){
  const a=G.hands[0],step=Math.min(.64,9.05/Math.max(1,a.length-1));
  return a.map((id,i)=>{const lift=G.selected.has(id)?.23:0;return {id,x:(i-(a.length-1)/2)*step,y:.09+cp*lift,z:2.54+sp*lift,w:step-.105,h:.039,d:1.04};});
}
function buttons(){
  if(G.stage==='end')return [{id:'yes',text:'再来',x:0,y:.093,z:1.24,w:2.04,h:.14,d:.57,on:true}];
  const bidding=G.stage==='bid'||G.stage==='redeal',ready=G.turn===0&&(G.stage==='bid'||G.stage==='play');
  return [{id:'yes',text:bidding?'Bid':'Play',x:-1.17,y:.093,z:1.24,w:1.92,h:.14,d:.57,on:ready&&(bidding||G.selected.size>0)},{id:'no',text:bidding?'No Bid':'Pass',x:1.17,y:.093,z:1.24,w:1.92,h:.14,d:.57,on:ready&&(bidding||!!G.last)}];
}
function ray(){const q=(mx*2/W-1)*F*W/H,u=(1-my*2/H)*F;return [q,sp+u*cp,-cp+u*sp];}
function rayBox(b,d){
  const centers=[b.x,b.y,b.z],orig=[0,8,9],size=[b.w,b.h,b.d];let lo=0,hi=100;
  for(let i=0;i<3;i++){
    const a=centers[i]-size[i]/2-orig[i],c=centers[i]+size[i]/2-orig[i];
    if(Math.abs(d[i])<1e-8){if(a>0||c<0)return Infinity;continue;}
    lo=Math.max(lo,Math.min(a/d[i],c/d[i]));hi=Math.min(hi,Math.max(a/d[i],c/d[i]));if(lo>hi)return Infinity;
  }
  return lo;
}
function target(){const d=ray();let at=Infinity,result=null;for(const b of handSlots().concat(buttons())){const t=rayBox(b,d);if(t<at){at=t;result=b;}}return result;}
function act(yes){const b=buttons().find(b=>b.id===(yes?'yes':'no'));if(!b||!b.on)return;if(G.stage==='end')deal();else if(G.stage==='bid')bid(yes);else if(yes)submit();else pass(0);}
function toggle(id){if(G.stage!=='play'||G.turn!==0||id===undefined)return;G.note='';if(G.selected.has(id))G.selected.delete(id);else G.selected.add(id);}
function init(options){const o=options||{};W=o.width||1100;H=o.height||700;seed=(Number(o.seed)||4217)>>>0;mx=W/2;my=H/2;old={};deal();return view();}
function tick(input){
  const I=input||{},dt=Math.min(1.5,Math.max(0,Number(I.dt)||0)),k=I.keys||{},p=I.pointer||{};
  const now={};for(const key of ['ArrowLeft','ArrowRight','Space','Enter','KeyP','KeyR'])now[key]=Array.isArray(k)?k.includes(key):!!k[key];
  const pressed=key=>now[key]&&!old[key];old=now;
  if(p.dx||p.dy){mx=Math.max(0,Math.min(W,mx+(Number(p.dx)||0)));my=Math.max(0,Math.min(H,my+(Number(p.dy)||0)));G.keyFocus=false;}
  if(G.stage==='redeal'||(G.status==='playing'&&G.turn!==0)){
    G.timer-=dt;if(G.timer<=0){if(G.stage==='redeal')deal();else if(G.stage==='bid')bid(wantsBid(G.turn));else computer(G.turn);}
  }
  if(pressed('ArrowLeft')||pressed('ArrowRight')){G.keyFocus=true;const n=G.hands[0].length;if(n)G.focus=(G.focus+(pressed('ArrowRight')?1:-1)+n)%n;}
  if(pressed('Space')){G.keyFocus=true;toggle(G.hands[0][G.focus]);}
  if(pressed('Enter')||(pressed('KeyR')&&G.stage==='end'))act(true);else if(pressed('KeyP'))act(false);else if(p.primary){
    G.keyFocus=false;const b=target();if(b){if(typeof b.id==='number')toggle(b.id);else act(b.id==='yes');}
  }
  return view();
}
function view(){
  const objects=[],decor=[],marks=[],slots=handSlots(),bs=buttons(),hover=G.keyFocus?null:target(),front=[],publicCards=[],bottomFaces=[];
  const focus=G.keyFocus?G.hands[0][G.focus]:hover&&typeof hover.id==='number'?hover.id:undefined;
  function obj(id,x,y,z,w,h,d,color,yaw,assetId,kind){if(objects.length>=128)return;const o={id,kind:kind||'box',x,y,z,w,h,d,color};if(yaw!==undefined)o.yaw=yaw;if(assetId)o.assetId=assetId;objects.push(o);}
  function card(key,id,x,y,z,w,d,back,selected){const color=back?'#FFFFFF':(selected?chosen:paper)[suit(id)];obj(key,x,y,z,w,.039,d,color,0,back?A.back:undefined);return {key,id,x,y,z,w,d,color};}
  function line(key,x,y,z,dx,dz,col,th){obj(key,x+dx*.5,y,z+dz*.5,Math.hypot(dx,dz)+th*.55,.005,th,col,-Math.atan2(dz,dx));}
  function label(b,col){
    const replay=b.text==='再来',chars=Array.from(b.text),widths=chars.map(c=>glyphWidth[c]??10),gap=replay?.61/.045-10:3.2;
    const units=widths.reduce((sum,w)=>sum+w,0)+gap*(chars.length-1),sx=Math.min(.045,(b.w-.24)/units),sz=.045,top=b.y+b.h/2+.004,z=b.z-5*sz;
    let x=b.x-units*sx/2;
    for(let j=0;j<chars.length;j++){
      glyph[chars[j]].forEach(([u,v,a,c,fill],i)=>{
        const key='label-'+b.id+'-'+j+'-'+i;
        if(fill)obj(key,x+(u+a)*sx/2,top+(fill===2?.005:0),z+(v+c)*sz/2,(a-u)*sx,.005,(c-v)*sz,fill===2?col:'#FFFFFF');
        else line(key,x+u*sx,top,z+v*sz,(a-u)*sx,(c-v)*sz,'#FFFFFF',.034);
      });
      x+=(widths[j]+gap)*sx;
    }
  }
  function print(a){
    const r=rank(a.id),joker=r>=13,w=r===7?.234:.189,d=joker?.51:.307,x=a.x-a.w/2+.059,z=a.z-a.d/2+.085,y=a.y+.024,col=ink[suit(a.id)];
    const parts=strokes[R[r]];if(objects.length+parts.length>128)return;
    for(let i=0;i<parts.length;i++){
      const [u,v,s,t,fill]=parts[i],dx=(s-u)*w,dz=(t-v)*d,key=a.key+'-rank-'+i;
      if(fill)obj(key,x+(s+u)*w/2,y+(fill===1?.006:0),z+(t+v)*d/2,dx,.005,dz,fill===1?a.color:col);
      else line(key,x+u*w,y,z+v*d,dx,dz,col,.025);
    }
    if(!joker)marks.push({a,x:x+w/2,y,z:z+d+.141,col});
  }
  obj('floor',0,-.65,0,27,.14,23,'#162C33');
  obj('table-rim',0,-.17,0,11.28,.28,6.28,'#5A3426');
  obj('felt',0,-.03,0,11,.06,6,'#FFFFFF',0,A.table);
  decor.push(['center-mat',0,.011,-.03,9.30,.018,1.24,'#163F37']);
  for(let i=1;i<=2;i++){
    const x=i===1?-4.62:4.62,key='cpu'+i;
    obj(key,x,.75,-1.53,1.19,1.18,.115,'#FFFFFF',i===1?.31:-.31,i===1?A.left:A.right);
    decor.push([key+'-base',x,.065,-1.62,1.38,.13,.62,G.land===i?'#CE9C45':'#263D42']);
    if(G.hands[i].length)decor.push([key+'-back',x,.082,-.98,.45,.039,.59,'#FFFFFF',0,A.back]);
    if(G.turn===i&&G.status==='playing'&&G.stage!=='redeal')decor.push([key+'-turn',x,1.50,-1.53,.19,.19,.19,'#FFCD68',undefined,undefined,'sphere']);
  }
  for(const b of bs){
    const hot=hover&&hover.id===b.id;
    const col=b.id==='yes'?(b.on?(hot?'#14875B':'#176C4B'):'#33564B'):(b.on?(hot?'#C04546':'#A22E37'):'#684248');
    obj('button-'+b.id,b.x,b.y,b.z,b.w,b.h,b.d,col);label(b,col);
  }
  if(!G.keyFocus){
    const d=ray(),surface=hover?rayBox(hover,d):(8-.032)/-d[1],t=Math.max(2,Math.min(22,surface-.095));
    obj('mouse',d[0]*t,8+d[1]*t,9+d[2]*t,.054,.038,.054,hover?'#FFD069':'#F9FFEE',undefined,undefined,'sphere');
  }
  for(const b of slots){const selected=G.selected.has(b.id);front.push(card('hand-'+b.id,b.id,b.x,b.y,b.z,b.w,b.d,false,selected));
    if(focus===b.id)decor.unshift(['hand-focus',b.x,b.y+.027,b.z+.38,b.w*.60,.009,.050,selected?'#8C462D':'#188D8D']);
  }
  // Reserve glyph slots before drawing optional decoration. Each physical card keeps its own ID and rank.
  if(G.stage==='play'&&front.length===20){front.sort((a,b)=>strokes[R[rank(b.id)]].length-strokes[R[rank(a.id)]].length);}
  for(const a of front)print(a);
  for(let i=0;i<3;i++){
    const a=card('bottom-'+G.bottom[i],G.bottom[i],(i-1)*.67,.06,-2.24,.55,.74,G.land<0,false);
    if(G.land>=0)bottomFaces.push(a);
  }
  if(G.last){
    const c=G.last.cards,n=c.length,step=Math.min(.66,8.45/Math.max(1,n-1));
    for(let i=0;i<n&&objects.length<128;i++)publicCards.push(card('public-'+c[i],c[i],(i-(n-1)/2)*step,.075+i*.007,-.04,.62,.87,false,false));
  }
  for(const a of publicCards)print(a);
  for(const a of bottomFaces)print(a);
  for(const a of decor)obj(...a);
  for(const {a,x,y,z,col} of marks){if(objects.length>=128)break;const s=suit(a.id);obj(a.key+'-suit',x,y,z,s===2?.066:.078,.008,s===0?.064:.092,col,s===3?Math.PI/4:undefined,undefined,s===0||s===1?'cylinder':'box');}
  const seats=N.map((n,i)=>n+(G.land<0?'':G.land===i?'·地主':'·农民')+' '+G.hands[i].length+(G.stage==='bid'&&G.bids[i]!==undefined?'（'+(G.bids[i]?'抢':'不抢')+'）':'')).join('｜');
  const pending=G.last?N[G.last.p]+' '+T[G.last.s.t]+' '+G.last.cards.map(id=>R[rank(id)]).join(' '):'';
  const actions=bs.map(b=>'「'+b.text+'」'+(b.on?'':'（不可用）')).join('　');
  let header,detail;
  if(G.stage==='end'){header=(G.status==='won'?'胜利':'失败')+' · '+G.note;detail=[pending,'回车再来'].filter(Boolean).join('｜');}
  else if(G.stage==='redeal'){header='重新发牌';detail=G.note;}
  else if(G.stage==='bid'){header='抢地主 · '+(G.turn===0?'轮到你':N[G.turn]+'考虑中');detail=G.turn===0?'三张底牌未揭':'等待电脑选择';}
  else{
    header=(G.turn===0?'轮到你':N[G.turn]+'出牌中')+' · '+(G.last?'跟牌':'领出');
    const sel=Array.from(G.selected).sort((a,b)=>a-b),hint=focus===undefined?'':'指向 '+face(focus);
    detail=[G.note,pending,sel.length?'已选 '+sel.map(face).join(' '):'',hint,G.turn===0&&!G.last?'领出不能过牌':'',G.hands[0].length>=19?'手牌 '+G.hands[0].map(id=>R[rank(id)]).join(' '):''].filter(Boolean).join('｜');
  }
  return JSON.stringify({status:G.status,camera,sky:'#1D3841',objects,hud:{objective:actions+'｜'+header+'｜'+seats,detail}});
}