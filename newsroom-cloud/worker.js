import admin from "./admin.html";
import { serveCardStudio } from "./card-studio.js";

const categories = { 정치: "politics", 경제: "economy", 사회: "society", 문화: "culture" };
const escape = (value) => String(value).replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const html = (value, status=200) => new Response(value, { status, headers: {"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"} });
const json = (value, status=200) => Response.json(value, {status,headers:{"Cache-Control":"no-store"}});
const missing = () => html("<h1>기사를 찾을 수 없습니다.</h1><a href='/'>내손에복지</a>", 404);

async function authorized(request, secret) {
  if (!secret) return false;
  const auth = request.headers.get("Authorization") || "";
  const expected = "Basic " + btoa("editor:" + secret);
  const encoder = new TextEncoder();
  const values = await Promise.all([auth,expected].map(s=>crypto.subtle.digest("SHA-256",encoder.encode(s))));
  return crypto.subtle.timingSafeEqual(values[0], values[1]);
}

function youtube(value) {
  try {
    const url = new URL(value);
    const [kind, segment] = url.pathname.split("/").filter(Boolean);
    if (url.protocol !== "https:") return "";
    let id;
    if (url.hostname === "youtu.be") id = kind;
    if (["youtube.com","www.youtube.com","m.youtube.com"].includes(url.hostname)) {
      id = kind === "watch" ? url.searchParams.get("v") : ["shorts","embed","live"].includes(kind) ? segment : "";
    }
    return /^[\w-]{11}$/.test(id || "") ? id : "";
  } catch { return ""; }
}

function renderArticle(row) {
  const body = row.body.trim().split(/\n\s*\n/).map(part => {
    if (part.startsWith("# ")) return "<h1>"+escape(part.slice(2))+"</h1>";
    if (part.startsWith("## ")) return "<h2>"+escape(part.slice(3))+"</h2>";
    const graphic = /^!\[([^\]]*)\]\((\/article-media\/[a-f0-9]{24}\.(?:jpg|png|webp)|chart\.svg)\)$/.exec(part);
    if (graphic) {
      const source = graphic[2] === "chart.svg" ? "/images/"+row.id+".svg" : graphic[2];
      return '<figure><img src="'+source+'" alt="'+escape(graphic[1])+'"><figcaption>'+escape(graphic[1])+'</figcaption></figure>';
    }
    const link = /^\[([^\]]+)\]\(<?(https:\/\/[^>\s]+?)>?\)$/.exec(part);
    if (link) {
      const id = link[1] === "유튜브 영상" && youtube(link[2]);
      const original = '<a target="_blank" rel="noopener noreferrer" href="'+escape(link[2])+'">'+escape(link[1])+'</a>';
      return id ? '<figure><iframe title="유튜브 영상" loading="lazy" allowfullscreen src="https://www.youtube-nocookie.com/embed/'+id+'" style="width:100%;aspect-ratio:16/9;border:0"></iframe>'+original+'</figure>' : '<p>'+original+'</p>';
    }
    return "<p>"+escape(part).replaceAll("\n","<br>")+"</p>";
  }).join("");
  return html('<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+escape(row.title)+' · 내손에복지</title><link rel="stylesheet" href="/assets/style.css"><link rel="manifest" href="/manifest.json"><link rel="apple-touch-icon" href="/icons/dongne-192.png"><header><nav><a href="/">내손에복지</a><a href="/planning.html">기획기사</a></nav></header><main><article class="article">'+body+'</article></main></html>');
}

async function image(request, env) {
  const size = Number(request.headers.get("Content-Length") || 0);
  if (size > 5 * 1024 * 1024) return json({error:"사진은 5MB까지 올릴 수 있습니다."},400);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length || bytes.length > 5 * 1024 * 1024) return json({error:"사진 크기를 확인해 주세요."},400);
  const first = Array.from(bytes.slice(0, 8)).join(",");
  const chars = new TextDecoder().decode(bytes.slice(0,12));
  const ext = first === "137,80,78,71,13,10,26,10" ? "png" : first.startsWith("255,216,255,") ? "jpg"
    : chars.startsWith("RIFF") && chars.slice(8)==="WEBP" ? "webp" : "";
  if (!ext) return json({error:"JPG, PNG, WebP 파일만 올릴 수 있습니다."},400);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
  const key = Array.from(hash.slice(0,12), n=>n.toString(16).padStart(2,"0")).join("")+"."+ext;
  await env.MEDIA.put(key,bytes,{httpMetadata:{contentType:"image/"+(ext==="jpg"?"jpeg":ext)}});
  return json({url:"/article-media/"+key});
}

async function editor(request, env, path, url) {
  if (!await authorized(request,env.CMS_PASSWORD)) return new Response("편집자 인증이 필요합니다.",{status:401,headers:{"WWW-Authenticate":'Basic realm="Dongne CMS", charset="UTF-8"',"Cache-Control":"no-store"}});
  if (path === "/admin/card-studio" || path.startsWith("/api/cms/card-studio")) {
    return serveCardStudio(request, env, url);
  }
  if (request.method === "POST" && (request.headers.get("X-Newsroom-Action") !== "edit" || (request.headers.get("Origin") && request.headers.get("Origin") !== url.origin))) return json({error:"요청을 확인해 주세요."},403);
  if (path === "/admin" && request.method === "GET") return html(admin);
  if (path === "/api/cms/image" && request.method === "POST") return image(request,env);
  if (path !== "/api/cms") return missing();
  if (request.method === "GET") {
    const id = url.searchParams.get("id");
    if (id) return json(await env.DB.prepare("SELECT * FROM articles WHERE id = ?").bind(id).first());
    const {results} = await env.DB.prepare("SELECT id,title,category,visible FROM articles ORDER BY updated_at DESC,title").all();
    return json(results);
  }
  if (request.method !== "POST") return json({error:"지원하지 않는 요청입니다."},405);
  const item = await request.json();
  const title = typeof item.title==="string" ? item.title.trim() : "";
  if (!title || title.length > 180 || /[\r\n]/.test(title) || typeof item.body !== "string" || item.body.length > 100000
      || (item.category !== "" && !Object.hasOwn(categories,item.category))
      || typeof item.visible !== "boolean" || (item.visible && !item.category)) return json({error:"제목과 본문, 공개할 기사의 분류를 확인해 주세요."},400);
  if (item.id && !/^[a-zA-Z0-9_-]+$/.test(item.id)) return json({error:"기사 번호가 올바르지 않습니다."},400);
  const id = item.id || "cms-"+crypto.randomUUID();
  const prior = await env.DB.prepare("SELECT existing,photo FROM articles WHERE id=?").bind(id).first();
  const body = "# "+title+"\n\n"+item.body.replace(/^#[ \t]+[^\r\n]+\r?\n*/, "").trim();
  const photo = /!\[[^\]]*\]\((\/article-media\/[a-f0-9]{24}\.(?:png|jpg|webp))\)/.exec(body)?.[1] || prior?.photo || "";
  await env.DB.prepare("INSERT INTO articles (id,title,body,category,visible,edited,existing,photo) VALUES (?,?,?,?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,body=excluded.body,category=excluded.category,visible=excluded.visible,edited=1,photo=excluded.photo,updated_at=CURRENT_TIMESTAMP")
    .bind(id,title,body,item.category,Number(item.visible),prior?.existing || 0,photo).run();
  return json({id});
}

function card(row) {
  const href = "/articles/"+row.id+".html";
  return '<article class="card"><a href="'+href+'">'+(row.photo ? '<img alt="" src="'+escape(row.photo)+'">' : '')+'<h3>'+escape(row.title)+'</h3></a></article>';
}

async function homepage(request, env, path) {
  const {results} = await env.DB.prepare("SELECT id,title,category,visible,existing,edited,photo FROM articles ORDER BY updated_at DESC").all();
  const rows = new Map(results.map(row=>[row.id,row]));
  const staticPath = path === "/" ? "/index.html" : path;
  const response = await env.ASSETS.fetch(new Request(new URL(staticPath,request.url),request));
  const rewriter = new HTMLRewriter().on("header nav",{element(e){e.append('<a href="/admin">기사 관리</a>',{html:true});}});
  rewriter.on("article[data-article]",{element(e){
    const row=rows.get(e.getAttribute("data-article"));
    if (row && (!row.visible || (row.edited && path !== "/planning.html"))) e.remove();
    else if (row?.edited) e.replace(card(row), {html:true});
  }});
  if (path !== "/planning.html") {
    for (const [category, anchor] of Object.entries(categories)) {
      const rendered = results.filter(r=>r.visible && r.category===category && (r.edited || !r.existing)).map(card).join("");
      if (rendered) rewriter.on("#"+anchor+" > .cards",{element(e){e.prepend(rendered,{html:true});}});
    }
  }
  return rewriter.transform(response);
}

export default {
  async fetch(request,env) {
    const url=new URL(request.url), path=url.pathname;
    try {
      if (path === "/admin" || path === "/admin/card-studio" || path.startsWith("/api/cms")) return await editor(request,env,path,url);
      const match=/^\/articles\/([a-zA-Z0-9_-]+)\.html$/.exec(path);
      if (match) {
        const row=await env.DB.prepare("SELECT * FROM articles WHERE id=?").bind(match[1]).first();
        if (row && !row.visible) return missing();
        if (row?.edited) return renderArticle(row);
      }
      if (/^\/article-media\/[a-f0-9]{24}\.(?:jpg|png|webp)$/.test(path)) {
        const object=await env.MEDIA.get(path.split("/").pop());
        if (!object) return missing();
        const headers=new Headers({"X-Content-Type-Options":"nosniff","Cache-Control":"public, max-age=86400"});
        object.writeHttpMetadata(headers);
        return new Response(object.body,{headers});
      }
      if (["/","/index.html","/planning.html"].includes(path)) return await homepage(request,env,path);
      return env.ASSETS.fetch(request);
    } catch (error) {
      console.error(error);
      return json({error:"요청을 처리하지 못했습니다."},500);
    }
  }
};
