import page from "./card-studio.html";
import original from "./card-original.json";

const filePattern = /^(?:original-(?:cover|launch|reach|regions)|[a-f0-9]{32})\.(?:png|jpg|webp)$/;
const hex = /^#[0-9a-f]{6}$/i;
const mime = {png:"image/png",jpg:"image/jpeg",webp:"image/webp"};
const error = (message,status=400) => Response.json({error:message},{status});
const number = (n,min,max) => Number.isInteger(n) && n>=min && n<=max;

function validLayer(layer) {
  if (!layer || !/^[\w-]{1,60}$/.test(layer.id || "") ||
      !number(layer.x,0,1020) || !number(layer.y,0,1305) ||
      !number(layer.w,60,1080-layer.x) || !number(layer.h,40,1350-layer.y)) return false;
  if (layer.kind==="image") return filePattern.test(layer.file || "");
  return layer.kind==="text" && typeof layer.text==="string" && layer.text.length<=2000 &&
    number(layer.size,12,220) && hex.test(layer.color) && [400,700].includes(layer.weight) &&
    ["left","center","right"].includes(layer.align) && ["sans","serif","mono"].includes(layer.family);
}

function validDeck(deck) {
  if (!deck || typeof deck.title!=="string" || deck.title.length>250 ||
      typeof deck.source!=="string" || deck.source.length>2000 ||
      !Array.isArray(deck.cards) || deck.cards.length!==4) return false;
  if(deck.source){
    try {if(!["https:","http:"].includes(new URL(deck.source).protocol))return false;}
    catch {return false;}
  }
  return deck.cards.every(card => card && hex.test(card.color) &&
    (card.background==="" || filePattern.test(card.background || "")) &&
    Array.isArray(card.layers) && card.layers.length<=32 && card.layers.every(validLayer) &&
    new Set(card.layers.map(layer=>layer.id)).size===card.layers.length);
}

export async function serveCardStudio(request, env, url) {
  const path=url.pathname, method=request.method;
  if (path==="/admin/card-studio" && method==="GET") return new Response(page,{
    headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"}
  });
  if(method==="POST" && (request.headers.get("X-Newsroom-Action")!=="card-studio" ||
     (request.headers.get("Origin") && request.headers.get("Origin")!==url.origin))) return error("요청을 확인해 주세요.",403);
  const base="/api/cms/card-studio";
  if(path===base && method==="GET"){
    if(url.searchParams.has("original"))return Response.json(original,{headers:{"Cache-Control":"no-store"}});
    const row=await env.DB.prepare("SELECT content FROM card_studio WHERE id=1").first();
    return Response.json(row?JSON.parse(row.content):original,{headers:{"Cache-Control":"no-store"}});
  }
  if(path===base && method==="POST"){
    const body=await request.text();
    if(body.length>300000)return error("편집 내용이 너무 큽니다.");
    let deck;
    try {deck=JSON.parse(body);}catch{return error("편집 내용을 읽을 수 없습니다.");}
    if(!validDeck(deck))return error("카드 배치와 기사 정보를 확인해 주세요.");
    await env.DB.prepare("INSERT INTO card_studio(id,content) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET content=excluded.content,updated_at=CURRENT_TIMESTAMP").bind(body).run();
    return Response.json({saved:true});
  }
  if(path===base+"/upload" && method==="POST"){
    if(Number(request.headers.get("Content-Length"))>5*1024*1024)return error("이미지는 5MB까지 올릴 수 있습니다.");
    const bytes=new Uint8Array(await request.arrayBuffer());
    if(bytes.length>5*1024*1024)return error("이미지는 5MB까지 올릴 수 있습니다.");
    const head=Array.from(bytes.slice(0,8)).join(",");
    const chars=new TextDecoder().decode(bytes.slice(0,12));
    const ext=head==="137,80,78,71,13,10,26,10"?"png":head.startsWith("255,216,255,")?"jpg":
      chars.startsWith("RIFF")&&chars.slice(8)==="WEBP"?"webp":"";
    const exporting=url.searchParams.has("export");
    if(!ext || (exporting&&ext!=="png"))return error("JPG, PNG, WebP 파일을 확인해 주세요.");
    const key=crypto.randomUUID().replaceAll("-","")+"."+ext;
    await env.MEDIA.put("card-studio/"+key,bytes,{httpMetadata:{contentType:mime[ext]}});
    return Response.json({key});
  }
  const key=path.startsWith(base+"/files/") && path.slice((base+"/files/").length);
  if(method==="GET" && key && filePattern.test(key)){
    const file=await env.MEDIA.get("card-studio/"+key);
    if(!file)return error("파일을 찾을 수 없습니다.",404);
    const headers=new Headers({"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"});
    file.writeHttpMetadata(headers);
    const download=url.searchParams.get("download");
    if(/^[1-4]$/.test(download||"")) headers.set("Content-Disposition",'attachment; filename="card-'+download+'.png"');
    return new Response(file.body,{headers});
  }
  return error("페이지를 찾을 수 없습니다.",404);
}
