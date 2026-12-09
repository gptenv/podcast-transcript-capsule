const MAX_URL=2048;
export const PUBLIC_PAGE_LIMITS={maxHtmlBytes:180000,maxRobotsBytes:131072,maxRedirects:3,maxAssets:100,maxSelectedMediaAssets:8,maxMediaAssetBytes:128000,maxMediaTotalBytes:180000,userAgent:'LoaFMediaLabBot/1.0 (+https://github.com/gptenv/loaf-gptgif-pngspeak-media-lab)'};
function parseTagAttributes(source){const attrs={};for(const match of source.matchAll(/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g))attrs[match[1].toLowerCase()]=match[2]??match[3]??match[4]??'';return attrs;}
function publicMarkupUrl(value,base){if(typeof value!=='string'||!value.trim())return null;try{const u=new URL(value,base);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&u.href.length<=MAX_URL?u.href:null;}catch{return null;}}
export function auditMediaMarkup(html,baseUrl){
  const players=[];const sourceRe=/<source\b([^>]*)>/gi;const trackRe=/<track\b([^>]*)>/gi;
  for(const match of String(html).matchAll(/<(video|audio)\b([^>]*)>([\s\S]*?)<\/\1\s*>|<(video|audio)\b([^>]*)\s*\/?>/gi)){
    const kind=(match[1]||match[4]).toLowerCase(),attrs=parseTagAttributes(match[2]||match[5]||''),inner=match[3]||'';const sources=[];const tracks=[];
    const direct=publicMarkupUrl(attrs.src,baseUrl);if(direct)sources.push({url:direct,type:attrs.type||''});
    for(const s of inner.matchAll(sourceRe)){const a=parseTagAttributes(s[1]),url=publicMarkupUrl(a.src,baseUrl);if(url)sources.push({url,type:a.type||''});}
    for(const t of inner.matchAll(trackRe)){const a=parseTagAttributes(t[1]),url=publicMarkupUrl(a.src,baseUrl),trackKind=(a.kind||'subtitles').toLowerCase();if(url)tracks.push({url,kind:trackKind,language:a.srclang||'',label:a.label||''});}
    const captions=tracks.filter(t=>['captions','subtitles'].includes(t.kind));const hasName=!!(attrs['aria-label']||attrs['aria-labelledby']||attrs.title),hasControls=Object.hasOwn(attrs,'controls'),hasPoster=kind==='video'&&Object.hasOwn(attrs,'poster');
    const flags=[];if(kind==='video'&&!captions.length)flags.push('no-declared-captions-or-subtitles');if(!sources.length)flags.push('no-declared-source');if(!hasControls)flags.push('no-controls');if(kind==='video'&&!hasPoster)flags.push('no-poster');if(!hasName)flags.push('no-accessible-name-attribute');
    players.push({kind,sourceCount:sources.length,sources:sources.slice(0,10),tracks:tracks.slice(0,10),captionTrackCount:captions.length,hasControls,hasPoster,hasAccessibleNameAttribute:hasName,flags});
    if(players.length>=50)break;
  }
  return {playerCount:players.length,videoCount:players.filter(p=>p.kind==='video').length,audioCount:players.filter(p=>p.kind==='audio').length,players,scope:'Static HTML markup indicators only; no media was fetched or played, and this is not a WCAG conformance assessment.'};
}
export function validatePublicPageUrl(value){
  if(typeof value!=='string'||value.length>MAX_URL)throw new Error('url must be a public HTTP(S) URL under 2048 characters.');
  let url;try{url=new URL(value);}catch{throw new Error('url must be a valid public HTTP(S) URL.');}
  const host=url.hostname.toLowerCase().replace(/^\[|\]$/g,'');
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.port&&url.port!==(url.protocol==='https:'?'443':'80')||host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')||host.endsWith('.internal')||host.endsWith('.test')||host.endsWith('.invalid')||host.endsWith('.example')||/^\d+(\.\d+){0,3}$/.test(host)||host.includes(':'))throw new Error('Only public HTTP(S) hosts on standard ports are supported.');
  url.hash='';return url;
}
export function robotsAllows(robotsText,url,userAgent='*'){
  const groups=[];let group=null;
  for(const raw of String(robotsText||'').split(/\r?\n/)){
    const line=raw.replace(/#.*/,'').trim();const i=line.indexOf(':');if(i<0)continue;
    const key=line.slice(0,i).trim().toLowerCase(),value=line.slice(i+1).trim();
    if(key==='user-agent'){
      if(!group||group.rules.length){group={agents:[],rules:[]};groups.push(group);}group.agents.push(value.toLowerCase());
    }else if(['allow','disallow'].includes(key)&&group&&value)group.rules.push({allow:key==='allow',value});
  }
  const token=userAgent.toLowerCase();const applicable=groups.filter(g=>g.agents.some(a=>a==='*'||token.includes(a)));
  if(!applicable.length)return {allowed:true,matchedRule:null};
  const mostSpecific=Math.max(...applicable.flatMap(g=>g.agents.filter(a=>a==='*'||token.includes(a)).map(a=>a==='*'?0:a.length)));
  const rules=applicable.filter(g=>g.agents.some(a=>(a==='*'?0:a.length)===mostSpecific)).flatMap(g=>g.rules);
  const target=url.pathname+url.search;let best=null;
  for(const rule of rules){const pattern=rule.value;const escaped=pattern.replace(/[.+?^${}()|[\]\\]/g,'\\$&').replaceAll('*','.*').replace(/\\\$$/,'$');let matches=false;try{matches=new RegExp('^'+escaped).test(target);}catch{}if(matches&&(!best||pattern.length>best.value.length||pattern.length===best.value.length&&rule.allow))best=rule;}
  return {allowed:!best||best.allow,matchedRule:best?`${best.allow?'Allow':'Disallow'}: ${best.value}`:null};
}

export async function readLimited(response,limit,label='Response'){
  const reader=response.body?.getReader();if(!reader)return new Uint8Array();const parts=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>limit){await reader.cancel();throw new Error(`${label} exceeds the ${limit}-byte limit.`);}parts.push(value);}}
  finally{reader.releaseLock?.();}
  const out=new Uint8Array(size);let offset=0;for(const part of parts){out.set(part,offset);offset+=part.length;}return out;
}

export async function fetchSameOrigin(url,fetcher,maxRedirects=PUBLIC_PAGE_LIMITS.maxRedirects){
  let current=new URL(url);
  for(let i=0;i<=maxRedirects;i++){
    const response=await fetcher(current,{redirect:'manual',headers:{'user-agent':PUBLIC_PAGE_LIMITS.userAgent,accept:'text/html, text/plain;q=0.9'}});
    if(response.status<300||response.status>399)return {response,url:current};
    const location=response.headers.get('location');if(!location)throw new Error('Origin returned a redirect without a Location header.');
    const next=validatePublicPageUrl(new URL(location,current).href);
    if(next.origin!==url.origin)throw new Error('Cross-origin redirects are not followed.');
    if(i===maxRedirects)throw new Error('Page exceeded the redirect limit.');current=next;
  }
  throw new Error('Page exceeded the redirect limit.');
}

export async function capturePublicPage(value,{fetcher=fetch,HTMLRewriterImpl=globalThis.HTMLRewriter,maxHtmlBytes=PUBLIC_PAGE_LIMITS.maxHtmlBytes}={}){
  if(!Number.isInteger(maxHtmlBytes)||maxHtmlBytes<1||maxHtmlBytes>PUBLIC_PAGE_LIMITS.maxHtmlBytes)throw new Error(`maxHtmlBytes must be between 1 and ${PUBLIC_PAGE_LIMITS.maxHtmlBytes}.`);
  const target=validatePublicPageUrl(value);
  const robotsUrl=new URL('/robots.txt',target);let robotsResponse;
  try{({response:robotsResponse}=await fetchSameOrigin(robotsUrl,fetcher,PUBLIC_PAGE_LIMITS.maxRedirects));}catch(error){throw new Error(`Could not check robots.txt: ${error.message}`);}
  if(!robotsResponse.ok)throw new Error(`robots.txt returned HTTP ${robotsResponse.status}; capture stopped.`);
  const robotsBytes=await readLimited(robotsResponse,PUBLIC_PAGE_LIMITS.maxRobotsBytes,'robots.txt');
  const policy=robotsAllows(new TextDecoder().decode(robotsBytes),target,'LoaFMediaLabBot');
  if(!policy.allowed)throw new Error(`robots.txt disallows this URL (${policy.matchedRule}).`);
  const {response,url}=await fetchSameOrigin(target,fetcher,PUBLIC_PAGE_LIMITS.maxRedirects);
  if(!response.ok)throw new Error(`Page returned HTTP ${response.status}.`);
  const type=response.headers.get('content-type')||'';if(!/^text\/html\b/i.test(type))throw new Error('Page is not served as HTML.');
  if(typeof HTMLRewriterImpl!=='function')throw new Error('HTMLRewriter is unavailable in this runtime.');
  const bytes=await readLimited(response,maxHtmlBytes,'HTML page');
  const html=new TextDecoder('utf-8',{fatal:false}).decode(bytes);const metadata={title:'',description:'',headings:[],links:[],images:[],media:[]};
  let heading='';
  const rewriter=new HTMLRewriterImpl()
    .on('title',new class{ text(t){if(t.last)metadata.title+=t.text;else metadata.title+=t.text;} })
    .on('meta',new class{ element(e){const name=(e.getAttribute('name')||e.getAttribute('property')||'').toLowerCase();if(['description','og:description'].includes(name)&&!metadata.description)metadata.description=e.getAttribute('content')||'';} })
    .on('h1,h2,h3',new class{ element(e){heading='';} text(t){heading+=t.text;if(t.last&&heading.trim())metadata.headings.push(heading.trim().slice(0,500));} })
    .on('a[href]',new class{ element(e){if(metadata.links.length<PUBLIC_PAGE_LIMITS.maxAssets){try{const u=new URL(e.getAttribute('href'),url);if(['http:','https:'].includes(u.protocol)&&u.href.length<=MAX_URL)metadata.links.push({url:u.href,text:(e.getAttribute('aria-label')||e.getAttribute('title')||'').slice(0,300)});}catch{}}} })
    .on('img[src],source[src],video[src],audio[src],track[src]',new class{ element(e){if(metadata.images.length+metadata.media.length>=PUBLIC_PAGE_LIMITS.maxAssets)return;try{const u=new URL(e.getAttribute('src'),url);if(!['http:','https:'].includes(u.protocol)||u.href.length>MAX_URL)return;const type=e.tagName.toLowerCase();const item={url:u.href,alt:(e.getAttribute('alt')||'').slice(0,300),type,...(type==='track'?{kind:(e.getAttribute('kind')||'subtitles').slice(0,40),language:(e.getAttribute('srclang')||'').slice(0,40),label:(e.getAttribute('label')||'').slice(0,120)}:{})};if(item.type==='img')metadata.images.push(item);else metadata.media.push(item);}catch{}} });
  await rewriter.transform(new Response(html,{headers:{'content-type':'text/html;charset=utf-8'}})).text();
  for(const key of ['links','images','media'])metadata[key]=[...new Map(metadata[key].map(item=>[item.url,item])).values()];
  const mediaCaptionAudit=auditMediaMarkup(html,url.href);
  return {url:url.href,robots:{checked:true,allowed:true},bytes:bytes.length,...metadata,mediaCaptionAudit,archiveFiles:[{path:'capture.json',dataBase64:btoa(unescape(encodeURIComponent(JSON.stringify({capturedAt:new Date().toISOString(),...metadata,mediaCaptionAudit}))))},{path:'page.html',dataBase64:btoa(unescape(encodeURIComponent(html)))}]};
}

export async function crawlPublicSite(value,{maxPages=4,depth=1,fetcher=fetch,HTMLRewriterImpl=globalThis.HTMLRewriter,pageCapture=capturePublicPage}={}){
  if(!Number.isInteger(maxPages)||maxPages<1||maxPages>8)throw new Error('maxPages must be an integer between 1 and 8.');
  if(!Number.isInteger(depth)||depth<0||depth>2)throw new Error('depth must be an integer between 0 and 2.');
  const start=validatePublicPageUrl(value),origin=start.origin,queue=[{url:start,depth:0}],visited=new Set(),pages=[],errors=[];
  const maxTotalHtmlBytes=180000,maxPageBytes=Math.floor(maxTotalHtmlBytes/maxPages),htmlFiles=[];
  while(queue.length&&pages.length<maxPages){
    const item=queue.shift(),key=item.url.href;
    if(visited.has(key))continue;visited.add(key);
    let captured;
    try{captured=await pageCapture(key,{fetcher,HTMLRewriterImpl,maxHtmlBytes:maxPageBytes});}
    catch(error){errors.push({url:key,error:String(error.message||error).slice(0,300)});continue;}
    if(new URL(captured.url).origin!==origin){errors.push({url:key,error:'Capture redirected outside the starting origin.'});continue;}
    const html=captured.archiveFiles?.find(file=>file.path==='page.html');
    if(!html)throw new Error('A captured page did not include its HTML payload.');
    htmlFiles.push(html.dataBase64);
    pages.push({url:captured.url,depth:item.depth,bytes:captured.bytes,title:String(captured.title||'').slice(0,500),description:String(captured.description||'').slice(0,500),headings:(captured.headings||[]).slice(0,10).map(value=>String(value).slice(0,200)),links:(captured.links||[]).slice(0,10),images:(captured.images||[]).slice(0,5),media:(captured.media||[]).slice(0,5),mediaCaptionAudit:captured.mediaCaptionAudit||{playerCount:0,videoCount:0,audioCount:0,players:[],scope:'Static HTML markup indicators only.'}});
    if(item.depth>=depth)continue;
    for(const link of captured.links||[]){
      if(queue.length+pages.length>=maxPages*4)break;
      try{const next=validatePublicPageUrl(new URL(link.url,captured.url).href);if(next.origin!==origin)continue;const nextKey=next.href;if(!visited.has(nextKey)&&!queue.some(entry=>entry.url.href===nextKey))queue.push({url:next,depth:item.depth+1});}catch{}
    }
  }
  if(!pages.length)throw new Error(`No pages could be captured: ${errors[0]?.error||'no eligible pages were found.'}`);
  const archiveFiles=htmlFiles.map((dataBase64,index)=>({path:`pages/${String(index+1).padStart(3,'0')}.html`,dataBase64}));
  const manifest={capturedAt:new Date().toISOString(),startUrl:start.href,origin,maxPages,depth,pages:pages.map(({url,depth:pageDepth,bytes,title,description,headings,images,media,mediaCaptionAudit})=>({url,depth:pageDepth,bytes,title,description,headings,images,media,mediaCaptionAudit})),errors};
  archiveFiles.push({path:'crawl.json',dataBase64:btoa(unescape(encodeURIComponent(JSON.stringify(manifest))))});
  return {...manifest,pages,archiveFiles};
}

async function readMediaRobots(origin,fetcher){
  const robotsUrl=new URL('/robots.txt',origin);
  let response;try{({response}=await fetchSameOrigin(robotsUrl,fetcher,PUBLIC_PAGE_LIMITS.maxRedirects));}catch(error){throw new Error(`Could not check media host robots.txt: ${error.message}`);}
  if(!response.ok){await response.body?.cancel();throw new Error(`Media host robots.txt returned HTTP ${response.status}; media capture stopped.`);}
  return new TextDecoder().decode(await readLimited(response,PUBLIC_PAGE_LIMITS.maxRobotsBytes,'robots.txt'));
}

async function fetchSelectedMediaAsset(value,fetcher,robotsCache,limit){
  let current=validatePublicPageUrl(value);
  const initialOrigin=current.origin;
  for(let redirects=0;redirects<=PUBLIC_PAGE_LIMITS.maxRedirects;redirects++){
    if(current.origin!==initialOrigin)throw new Error('Cross-origin media redirects are not followed.');
    let robots=robotsCache.get(current.origin);
    if(!robots){robots=await readMediaRobots(current.origin,fetcher);robotsCache.set(current.origin,robots);}
    const policy=robotsAllows(robots,current,'LoaFMediaLabBot');
    if(!policy.allowed)throw new Error(`robots.txt disallows this media URL (${policy.matchedRule}).`);
    const response=await fetcher(current,{redirect:'manual',headers:{'user-agent':PUBLIC_PAGE_LIMITS.userAgent,accept:'image/*, audio/*, video/*;q=0.9'}});
    if(response.status>=300&&response.status<=399){
      const location=response.headers.get('location');
      if(!location)throw new Error('Media host returned a redirect without a Location header.');
      if(redirects===PUBLIC_PAGE_LIMITS.maxRedirects)throw new Error('Media exceeded the redirect limit.');
      const next=validatePublicPageUrl(new URL(location,current).href);
      if(next.origin!==initialOrigin)throw new Error('Cross-origin media redirects are not followed.');
      current=next;continue;
    }
    if(response.status!==200){await response.body?.cancel();throw new Error(`Media returned HTTP ${response.status}.`);}
    const contentType=(response.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
    if(!/^(image\/(?:jpeg|png|gif|webp|avif)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|text\/vtt)$/.test(contentType)){await response.body?.cancel();throw new Error(`Unsupported media content type: ${contentType||'missing'}.`)}
    const declared=Number(response.headers.get('content-length'));
    if(Number.isFinite(declared)&&declared>limit){await response.body?.cancel();throw new Error(`Media exceeds the ${limit}-byte per-file limit.`);}
    return {url:current.href,contentType,bytes:await readLimited(response,limit,'Media file')};
  }
  throw new Error('Media exceeded the redirect limit.');
}

function toBase64(bytes){
  let binary='';for(let offset=0;offset<bytes.length;offset+=0x8000)binary+=String.fromCharCode(...bytes.subarray(offset,offset+0x8000));
  return btoa(binary);
}

async function sha256Hex(bytes){
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  return [...new Uint8Array(digest)].map(value=>value.toString(16).padStart(2,'0')).join('');
}

export async function captureSelectedMediaAssets(value,selectedValues,{fetcher=fetch,HTMLRewriterImpl=globalThis.HTMLRewriter,pageCapture=capturePublicPage,maxAssetBytes=PUBLIC_PAGE_LIMITS.maxMediaAssetBytes,maxTotalBytes=PUBLIC_PAGE_LIMITS.maxMediaTotalBytes}={}){
  if(!Array.isArray(selectedValues)||selectedValues.length<1||selectedValues.length>PUBLIC_PAGE_LIMITS.maxSelectedMediaAssets)throw new Error(`Select 1 to ${PUBLIC_PAGE_LIMITS.maxSelectedMediaAssets} media URLs from the captured page.`);
  if(!Number.isInteger(maxAssetBytes)||maxAssetBytes<1||maxAssetBytes>PUBLIC_PAGE_LIMITS.maxMediaAssetBytes)throw new Error(`maxAssetBytes must be between 1 and ${PUBLIC_PAGE_LIMITS.maxMediaAssetBytes}.`);
  if(!Number.isInteger(maxTotalBytes)||maxTotalBytes<1||maxTotalBytes>PUBLIC_PAGE_LIMITS.maxMediaTotalBytes)throw new Error(`maxTotalBytes must be between 1 and ${PUBLIC_PAGE_LIMITS.maxMediaTotalBytes}.`);
  const page=await pageCapture(value,{fetcher,HTMLRewriterImpl});
  const pageUrl=validatePublicPageUrl(page.url),available=new Map();
  for(const item of [...(page.images||[]),...(page.media||[])]){try{const url=validatePublicPageUrl(item.url);available.set(url.href,{...item,url});}catch{}}
  const selected=[];const seen=new Set();
  for(const value of selectedValues){
    const url=validatePublicPageUrl(value);
    if(seen.has(url.href))throw new Error('Duplicate media URLs are not allowed.');
    seen.add(url.href);
    const item=available.get(url.href);if(!item)throw new Error('Every selected URL must match an image, audio, or video URL found on the captured page.');
    selected.push(item);
  }
  const robotsCache=new Map();let totalBytes=0;const archiveFiles=[],assets=[];
  for(let index=0;index<selected.length;index++){
    const item=selected[index],remaining=maxTotalBytes-totalBytes;
    if(remaining<=0)throw new Error(`Selected media exceeds the ${maxTotalBytes}-byte total limit.`);
    const asset=await fetchSelectedMediaAsset(item.url.href,fetcher,robotsCache,Math.min(maxAssetBytes,remaining));
    totalBytes+=asset.bytes.length;
    const name=asset.url.split('/').at(-1).split(/[?#]/)[0].normalize('NFKD').replace(/[^a-zA-Z0-9._-]+/g,'_').replace(/^\.+/,'').slice(-80)||`asset-${index+1}`;
    const path=`assets/${String(index+1).padStart(3,'0')}-${name}`;
    const sha256=await sha256Hex(asset.bytes);
    archiveFiles.push({path,dataBase64:toBase64(asset.bytes)});
    assets.push({path,sourceUrl:item.url.href,finalUrl:asset.url,kind:item.type,contentType:asset.contentType,size:asset.bytes.length,sha256});
  }
  const manifest={schema:'loaf-media-capture-v1',capturedAt:new Date().toISOString(),pageUrl:pageUrl.href,title:String(page.title||'').slice(0,500),assets};
  archiveFiles.unshift({path:'media-capture.json',dataBase64:btoa(unescape(encodeURIComponent(JSON.stringify(manifest))))});
  return {pageUrl:pageUrl.href,title:manifest.title,assetCount:assets.length,totalBytes,assets,archiveFiles};
}

export async function captureCrawledSiteMedia(value,{mediaUrls,maxPages=4,depth=1,fetcher=fetch,HTMLRewriterImpl=globalThis.HTMLRewriter,pageCapture=capturePublicPage,maxAssetBytes=PUBLIC_PAGE_LIMITS.maxMediaAssetBytes,maxTotalBytes=PUBLIC_PAGE_LIMITS.maxMediaTotalBytes}={}){
  if(!Array.isArray(mediaUrls)||mediaUrls.length<1||mediaUrls.length>PUBLIC_PAGE_LIMITS.maxSelectedMediaAssets)throw new Error(`Select 1 to ${PUBLIC_PAGE_LIMITS.maxSelectedMediaAssets} media URLs discovered in the crawl.`);
  const crawl=await crawlPublicSite(value,{maxPages,depth,fetcher,HTMLRewriterImpl,pageCapture});
  const selections=new Map(),seen=new Set();
  for(const value of mediaUrls){
    const url=validatePublicPageUrl(value);
    if(seen.has(url.href))throw new Error('Duplicate media URLs are not allowed.');
    seen.add(url.href);
    const page=crawl.pages.find(entry=>[...(entry.images||[]),...(entry.media||[])].some(item=>{try{return validatePublicPageUrl(item.url).href===url.href;}catch{return false;}}));
    if(!page)throw new Error('Every selected URL must match media found on a page in this bounded crawl.');
    const group=selections.get(page.url)||[];group.push(url.href);selections.set(page.url,group);
  }
  const archiveFiles=[...crawl.archiveFiles],assets=[];let totalBytes=0;
  const pageBytes=crawl.pages.reduce((sum,page)=>sum+page.bytes,0);
  const archiveBudget=Math.min(maxTotalBytes,262144-pageBytes-16384);
  if(archiveBudget<1)throw new Error('Crawled HTML leaves insufficient room for a media bundle under the 256 KiB LoaF input limit.');
  for(const [pageUrl,urls] of selections){
    const result=await captureSelectedMediaAssets(pageUrl,urls,{fetcher,HTMLRewriterImpl,pageCapture,maxAssetBytes,maxTotalBytes:archiveBudget-totalBytes});
    totalBytes+=result.totalBytes;
    for(const asset of result.assets){const file=result.archiveFiles.find(entry=>entry.path===asset.path);const path=`assets/${String(assets.length+1).padStart(3,'0')}-${asset.path.split('/').at(-1).replace(/^\d+-/,'')}`;archiveFiles.push({...file,path});assets.push({...asset,path,pageUrl});}
  }
  const manifest={schema:'loaf-site-media-capture-v1',capturedAt:new Date().toISOString(),startUrl:crawl.startUrl,origin:crawl.origin,pages:crawl.pages.map(({url,depth:pageDepth,title})=>({url,depth:pageDepth,title})),assets};
  archiveFiles.push({path:'site-media-capture.json',dataBase64:btoa(unescape(encodeURIComponent(JSON.stringify(manifest))))});
  return {...manifest,totalBytes,assetCount:assets.length,archiveFiles};
}
