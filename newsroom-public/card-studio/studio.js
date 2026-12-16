const $ = id => document.getElementById(id);
const card = $("card");
const viewport = $("viewport");
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const fonts = { sans: "system-ui,sans-serif", serif: "serif", mono: "monospace" };
let deck, index = 0, selection = "", scale = 1;
const history = [];
const status = text => { $("status").textContent = text; };
const active = () => deck.cards[index];
const selected = () => active().layers.find(layer => layer.id === selection);
function checkpoint() {
  history.push({deck: structuredClone(deck), index});
  if (history.length > 50) history.shift();
  $("undo").disabled = false;
}
async function api(path = "", options = {}) {
  const headers = {"X-Newsroom-Action":"card-studio", ...options.headers};
  const response = await fetch("/api/cms/card-studio" + path, {...options, headers});
  if (!response.ok) {
    const reason = await response.json().catch(() => ({}));
    throw new Error(reason.error || "요청을 완료하지 못했습니다.");
  }
  return response.json();
}
function fit() {
  scale = viewport.clientWidth / 1080;
  card.style.transform = "scale(" + scale + ")";
}
new ResizeObserver(fit).observe(viewport);

function position(box, layer) {
  Object.assign(box.style, {
    left: layer.x + "px", top: layer.y + "px", width: layer.w + "px", height: layer.h + "px",
    fontSize: layer.size + "px", fontFamily: fonts[layer.family], color: layer.color,
    fontWeight: layer.weight, textAlign: layer.align
  });
}
function fitText(copy, layer) {
  let size = layer.size;
  copy.style.fontSize = size + "px";
  // Preserve the full copy within the layer if edits make the lines wrap.
  while (copy.scrollHeight > layer.h && size > 4) {
    size = Math.max(4, size - 2);
    copy.style.fontSize = size + "px";
  }
}
function choose(id) {
  selection = id;
  const layer = selected();
  for (const box of card.children) box.classList.toggle("selected", box.dataset.id === id);
  $("format").disabled = layer?.kind !== "text";
  $("replace-image").disabled = layer?.kind !== "image";
  $("remove").disabled = !layer;
  if (layer?.kind === "text") for (const key of ["family","size","color","weight","align"]) $(key).value = layer[key];
}
function handle(box, layer, kind) {
  const button = document.createElement("button");
  button.className = "grip " + kind;
  button.textContent = kind === "move" ? "↕" : "↘";
  button.ariaLabel = kind === "move" ? "요소 이동" : "요소 크기 조절";
  button.onpointerdown = event => {
    event.preventDefault();
    checkpoint();
    button.setPointerCapture(event.pointerId);
    const start = {...layer, px:event.clientX, py:event.clientY};
    button.onpointermove = next => {
      const dx = Math.round((next.clientX-start.px)/scale);
      const dy = Math.round((next.clientY-start.py)/scale);
      if (kind === "move") {
        layer.x = clamp(start.x+dx,0,1080-layer.w);
        layer.y = clamp(start.y+dy,0,1350-layer.h);
      } else {
        layer.w = clamp(start.w+dx,60,1080-layer.x);
        layer.h = clamp(start.h+dy,45,1350-layer.y);
      }
      position(box,layer);
      const copy=box.querySelector(".copy");
      if(copy) fitText(copy,layer);
    };
    button.onlostpointercapture = () => { button.onpointermove = null; };
  };
  return button;
}
const mediaUrl = key => "/api/cms/card-studio/files/" + key;
function render() {
  const current = active();
  $("page").textContent = (index+1)+" / 4";
  for (const id of ["prev","earlier"]) $(id).disabled = index===0;
  for (const id of ["next","later"]) $(id).disabled = index===3;
  $("undo").disabled = !history.length;
  $("article-title").value = deck.title;
  $("source-url").value = deck.source;
  $("background").value = current.color;
  card.style.backgroundColor = current.color;
  card.style.backgroundImage = current.background ? 'url("' + mediaUrl(current.background) + '")' : "none";
  card.style.backgroundSize = "contain";
  card.replaceChildren(...current.layers.map(layer => {
    const box = document.createElement("div");
    box.className="layer"; box.dataset.id=layer.id;
    position(box,layer);
    box.onpointerdown = () => choose(layer.id);
    if (layer.kind === "image") {
      const img = document.createElement("img");
      img.src=mediaUrl(layer.file);img.alt="카드 이미지";img.draggable=false;
      box.append(img);
    } else {
      const copy = document.createElement("div");
      copy.className="copy";copy.contentEditable="plaintext-only";
      copy.setAttribute("aria-label","카드 문구");copy.textContent=layer.text;
      copy.onfocus=()=>choose(layer.id);
      copy.onbeforeinput=()=>{ if (!copy.dataset.changed) { checkpoint();copy.dataset.changed="yes"; } };
      copy.onblur=()=>{ delete copy.dataset.changed; };
      copy.oninput=()=>{layer.text=copy.innerText.slice(0,2000);fitText(copy,layer);};
      box.append(copy);
    }
    box.append(handle(box,layer,"move"),handle(box,layer,"resize"));
    return box;
  }));
  choose(selection);
  for (const layer of current.layers) {
    const copy = card.querySelector('[data-id="'+layer.id+'"] .copy');
    if (copy) fitText(copy,layer);
  }
  fit();
}
function textLayer(text,x,y,w,h,size) {
  return {id:crypto.randomUUID(),kind:"text",text,x,y,w,h,size,family:"sans",color:"#ffffff",weight:700,align:"left"};
}
function blank() {
  return {title:"",source:"",cards:Array.from({length:4},()=>({color:"#172a3b",background:"",
    layers:[textLayer("제목",80,90,920,180,96),textLayer("본문",80,330,920,210,62)]}))};
}
function move(delta, reorder) {
  const next=index+delta;
  if(next<0||next>3)return;
  if(reorder){
    checkpoint();
    [deck.cards[index],deck.cards[next]]=[deck.cards[next],deck.cards[index]];
  }
  index=next;selection="";render();
}
$("prev").onclick=()=>move(-1,false);$("next").onclick=()=>move(1,false);
$("earlier").onclick=()=>move(-1,true);$("later").onclick=()=>move(1,true);
$("new").onclick=()=>{checkpoint();deck=blank();index=0;selection="";render();};
$("original").onclick=async()=>{
  try {const original=await api("?original=1");checkpoint();deck=original;index=0;selection="";render();status("편집 가능한 원본을 불러왔습니다.");}
  catch(error){status(error.message);}
};
$("undo").onclick=()=>{const previous=history.pop();if(previous){deck=previous.deck;index=previous.index;selection="";render();}};
for(const [id,key] of [["article-title","title"],["source-url","source"]]){
  $(id).onchange=()=>{checkpoint();deck[key]=$(id).value.trim();};
}
$("background").onchange=()=>{checkpoint();active().color=$("background").value;card.style.backgroundColor=active().color;};
$("text").onclick=()=>{checkpoint();const layer=textLayer("새 문구",90,600,900,150,68);active().layers.push(layer);selection=layer.id;render();};
$("remove").onclick=()=>{
  if(!selected())return;
  checkpoint();active().layers=active().layers.filter(layer=>layer.id!==selection);selection="";render();
};
for(const key of ["family","size","color","weight","align"]){
  $(key).onchange=()=>{
    const layer=selected();if(layer?.kind!=="text")return;
    checkpoint();const value=$(key).value;
    layer[key]=key==="size"?clamp(Math.round(Number(value)||12),12,220):key==="weight"?Number(value):value;
    render();
  };
}
async function upload(mode) {
  const file=$("image").files[0];
  if(!file||file.size>5*1024*1024){status("5MB 이하 이미지를 선택하세요.");return;}
  const target=active(), layer=selected();
  try{
    const {key}=await api("/upload",{method:"POST",body:file});
    if(active()!==target)return;
    checkpoint();
    if(mode==="background") {target.background=key;target.layers=[];selection="";}
    else if(mode==="replace" && layer?.kind==="image")layer.file=key;
    else{
      const img={id:crypto.randomUUID(),kind:"image",file:key,x:180,y:520,w:720,h:500};
      target.layers.push(img);selection=img.id;
    }
    $("image").value="";render();status("이미지를 불러왔습니다. 저장하면 편집 내용이 보관됩니다.");
  }catch(error){status(error.message);}
}
$("add-image").onclick=()=>upload("add");
$("replace-image").onclick=()=>upload("replace");
$("flattened").onclick=()=>upload("background");
$("save").onclick=async()=>{
  $("save").disabled=true;
  try{
    await api("",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(deck)});
    status("저장했습니다.");
  }catch(error){status(error.message);}finally{$("save").disabled=false;}
};
$("download").onclick=async()=>{
  $("download").disabled=true;
  const number=index+1;
  card.classList.add("exporting");
  try{
    await document.fonts.ready;
    const blob=await htmlToImage.toBlob(card,{width:1080,height:1350,pixelRatio:1,
      style:{transform:"none",position:"relative"},filter:element=>!element.classList?.contains("grip")});
    if(!blob)throw new Error("PNG를 만들지 못했습니다.");
    const {key}=await api("/upload?export=1",{method:"POST",body:blob});
    const link=document.createElement("a");
    link.href=mediaUrl(key)+"?download="+number;link.download="내손에복지-카드-"+number+".png";link.click();
    status("PNG를 저장했습니다.");
  }catch(error){status(error.message);}finally{card.classList.remove("exporting");$("download").disabled=false;}
};
api().then(saved=>{deck=saved;render();}).catch(error=>status(error.message));
