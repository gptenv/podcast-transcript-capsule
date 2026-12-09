import gifenc from 'gifenc';
import { parseGIF, decompressFrames } from 'gifuct-js';
const { GIFEncoder } = gifenc;

const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_BASE64_CHARS = 360_000;
const MAX_GPTGIF_FILE_BYTES = 1_800_000;
const PNG_SIGNATURE = Uint8Array.from([137,80,78,71,13,10,26,10]);

function toBytes(value, label = 'data') {
  if (typeof value !== 'string' || value.length > MAX_BASE64_CHARS || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error(`${label} must be valid base64 within the encoded payload limit.`);
  }
  const binary = atob(value);
  if (binary.length > MAX_SOURCE_BYTES) throw new Error(`${label} exceeds the ${MAX_SOURCE_BYTES}-byte source limit.`);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

function base64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}
export const bytesToBase64 = base64;

function concat(...arrays) {
  const size = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(size);
  let offset = 0;
  for (const a of arrays) { out.set(a, offset); offset += a.length; }
  return out;
}

function u32(n) { return Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n); }
function readU32(b, p) { return ((b[p] << 24) | (b[p+1] << 16) | (b[p+2] << 8) | b[p+3]) >>> 0; }
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);t[n]=c>>>0;}return t; })();
function crc32(bytes) { let c=0xffffffff; for(const b of bytes)c=CRC_TABLE[(c^b)&255]^(c>>>8); return (c^0xffffffff)>>>0; }
function chunk(type, data) { const name=new TextEncoder().encode(type); return concat(u32(data.length),name,data,u32(crc32(concat(name,data)))); }
async function compress(bytes, format='deflate') { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream(format))).arrayBuffer()); }
async function decompress(bytes,maxOutputBytes) {
  const reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();const chunks=[];let size=0;
  while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>maxOutputBytes){await reader.cancel();throw new Error('Decompressed PNG data exceeds the dimensions declared in IHDR.');}chunks.push(value);}
  return concat(...chunks);
}

export async function encodePngspeakBase64(input) {
  const source=toBytes(input);
  const width=Math.max(1,Math.ceil(Math.sqrt(Math.max(1,Math.ceil(source.length/4)))));
  const height=Math.max(1,Math.ceil(Math.max(1,Math.ceil(source.length/4))/width));
  const capacity=width*height*4;
  const pixels=new Uint8Array(capacity); pixels.set(source);
  const scanlines=new Uint8Array(height*(1+width*4));
  for(let y=0;y<height;y++)scanlines.set(pixels.subarray(y*width*4,(y+1)*width*4),y*(1+width*4)+1);
  const rawLength=(source.length.toString(16).length%2?`0${source.length.toString(16)}`:source.length.toString(16));
  const textLengthHex=(rawLength.length.toString(16).length%2?`0${rawLength.length.toString(16)}`:rawLength.length.toString(16));
  const text=new TextEncoder().encode(`license\0\0\0\0\0${textLengthHex} ${rawLength}`);
  const compressed=await compress(scanlines);
  const ihdr=concat(u32(width),u32(height),Uint8Array.of(8,6,0,0,0));
  const png=concat(PNG_SIGNATURE,chunk('IHDR',ihdr),chunk('iTXt',text),chunk('IDAT',compressed),chunk('IEND',new Uint8Array()));
  return {bytes:png, mimeType:'image/png', width,height,sourceBytes:source.length};
}

export async function decodePngspeakBase64(input) {
  const png=toBytes(input,'png');
  if(png.length<57 || !PNG_SIGNATURE.every((b,i)=>png[i]===b))throw new Error('Input is not a valid PNG signature.');
  let p=8,width=0,height=0,bitDepth=0,colorType=0,interlace=0,expectedLength=null;const idats=[];
  while(p+12<=png.length){const n=readU32(png,p);p+=4;if(n>MAX_SOURCE_BYTES*8||p+n+8>png.length)throw new Error('PNG chunk length is invalid or exceeds limits.');const type=new TextDecoder().decode(png.subarray(p,p+4));const typeBytes=png.subarray(p,p+4);p+=4;const data=png.subarray(p,p+n);p+=n;const expectedCrc=readU32(png,p);p+=4;if(crc32(concat(typeBytes,data))!==expectedCrc)throw new Error(`PNG ${type} chunk CRC mismatch.`);
    if(type==='IHDR'){width=readU32(data,0);height=readU32(data,4);bitDepth=data[8];colorType=data[9];interlace=data[12];}
    else if(type==='iTXt'&&expectedLength===null){const k=data.indexOf(0);if(k>=0&&new TextDecoder().decode(data.subarray(0,k))==='license'){const z=[];for(let i=0;i<data.length;i++)if(data[i]===0)z.push(i);if(z.length>=5){const body=new TextDecoder().decode(data.subarray(z[4]+1));const [lenHex,sourceHex]=body.split(' ',2);if(/^[0-9a-f]+$/.test(sourceHex||'')){const size=Number.parseInt(sourceHex,16);if(Number.isSafeInteger(size)&&size<=MAX_SOURCE_BYTES)expectedLength=size;}}}}
    else if(type==='IDAT')idats.push(data);
    else if(type==='IEND')break;
  }
  if(!width||!height||width*height*4>MAX_SOURCE_BYTES+4||bitDepth!==8||colorType!==6||interlace!==0)throw new Error('Only non-interlaced 8-bit RGBA PNGSpeak images within the size limit are supported.');
  if(expectedLength===null)throw new Error('PNGSpeak length metadata is missing or invalid.');
  const stride=width*4;const raw=await decompress(concat(...idats),height*(1+stride));if(raw.length!==height*(1+stride))throw new Error('PNG pixel stream length does not match IHDR dimensions.');const reconstructed=new Uint8Array(height*stride);let q=0;
  for(let y=0;y<height;y++){const filter=raw[q++];const row=raw.subarray(q,q+stride);q+=stride;const prev=y?reconstructed.subarray((y-1)*stride,y*stride):null;const dest=reconstructed.subarray(y*stride,(y+1)*stride);
    for(let x=0;x<stride;x++){const a=x>=4?dest[x-4]:0,b=prev?prev[x]:0,c=prev&&x>=4?prev[x-4]:0;let val=row[x];if(filter===1)val=(val+a)&255;else if(filter===2)val=(val+b)&255;else if(filter===3)val=(val+Math.floor((a+b)/2))&255;else if(filter===4){const t=a+b-c,pa=Math.abs(t-a),pb=Math.abs(t-b),pc=Math.abs(t-c);val=(val+(pa<=pb&&pa<=pc?a:pb<=pc?b:c))&255;}else if(filter!==0)throw new Error(`Unsupported PNG filter ${filter}.`);dest[x]=val;}}
  return {bytes:reconstructed.subarray(0,expectedLength),mimeType:'application/octet-stream',width,height,sourceBytes:expectedLength};
}

const MAX_LOAF_FILES=100;
const MAX_LOAF_TEXT_CHARS=1_500_000;

function safeArchivePath(value){
  if(typeof value!=='string'||!value||value.length>512||value.startsWith('/')||value.includes('\\')||value.includes('\0')||value.includes(':'))throw new Error('LoaF paths must be safe relative paths using forward slashes.');
  const parts=value.split('/');
  if(parts.some(part=>!part||part==='.'||part==='..'||/[. ]$/.test(part)))throw new Error('LoaF paths must be safe relative paths without empty, dot, parent, or Windows-ambiguous path segments.');
  if(new TextEncoder().encode(value).length>255)throw new Error('LoaF paths must fit within the 255-byte USTAR path limit.');
  return value;
}

function writeTarHeader(path,size){
  const encoded=new TextEncoder().encode(path);let split=-1;
  if(encoded.length>100){
    for(let i=path.lastIndexOf('/');i>0;i=path.lastIndexOf('/',i-1)){
      const prefix=new TextEncoder().encode(path.slice(0,i)),name=new TextEncoder().encode(path.slice(i+1));
      if(prefix.length<=155&&name.length<=100){split=i;break;}
    }
    if(split<0)throw new Error('LoaF path cannot be represented in the USTAR name and prefix fields.');
  }
  const header=new Uint8Array(512);const encoder=new TextEncoder();
  const put=(text,offset,length)=>header.set(encoder.encode(text).subarray(0,length),offset);
  const putBytes=(bytes,offset)=>header.set(bytes,offset);
  const oct=(n,length)=>n.toString(8).padStart(length-1,'0')+'\0';
  putBytes(encoder.encode(split<0?path:path.slice(split+1)),0);
  put(oct(0o644,8),100,8);put(oct(0,8),108,8);put(oct(0,8),116,8);put(oct(size,12),124,12);put(oct(0,12),136,12);
  header.fill(32,148,156);header[156]=48;put('ustar\0',257,6);put('00',263,2);
  if(split>=0)putBytes(encoder.encode(path.slice(0,split)),345);
  let sum=0;for(const byte of header)sum+=byte;
  put(sum.toString(8).padStart(6,'0')+'\0 ',148,8);
  return header;
}

async function encodeLoafFiles(entries){
  if(!Array.isArray(entries)||entries.length<1||entries.length>MAX_LOAF_FILES)throw new Error(`LoaF bundles must contain 1 to ${MAX_LOAF_FILES} files.`);
  const paths=new Set(),parts=[];let total=0;
  for(const entry of entries){
    const path=safeArchivePath(entry?.path);
    if(paths.has(path))throw new Error(`LoaF bundle contains duplicate path: ${path}`);
    paths.add(path);
    const bytes=toBytes(entry.dataBase64,`file ${path}`);total+=bytes.length;
    if(total>MAX_SOURCE_BYTES)throw new Error(`LoaF bundle exceeds the ${MAX_SOURCE_BYTES}-byte total source limit.`);
    parts.push(writeTarHeader(path,bytes.length),bytes,new Uint8Array((512-(bytes.length%512))%512));
  }
  const tar=concat(...parts,new Uint8Array(1024));
  const gzip=await compress(tar,'gzip');
  const hex=[...gzip].map(byte=>byte.toString(16).padStart(2,'0')).join('');
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(hex)));
  const hash=[...digest].map(byte=>byte.toString(16).padStart(2,'0')).join('');
  return {text:`SHA256(-)=${hash} ${hex}`,mimeType:'text/plain',sourceBytes:total,encodedBytes:gzip.length,files:entries.length,format:'LoaF'};
}

export async function encodeLoafBundle(files){
  if(!Array.isArray(files))throw new Error('files must be an array of {path,dataBase64} entries.');
  return encodeLoafFiles(files);
}

export async function encodeLoafBase64(input,{filename='media.bin'}={}){
  const source=toBytes(input);
  const name=String(filename).replace(/^.*[\\/]/,'').replace(/[^A-Za-z0-9._-]/g,'_').slice(0,100)||'media.bin';
  const result=await encodeLoafFiles([{path:name,dataBase64:base64(source)}]);
  return {...result,filename:name};
}

function readTarOctal(header,offset,length,label){
  const field=new TextDecoder().decode(header.subarray(offset,offset+length)).replace(/\0.*$/s,'').trim();
  if(!/^[0-7]+$/.test(field))throw new Error(`LoaF tar ${label} field is invalid.`);
  const value=Number.parseInt(field,8);
  if(!Number.isSafeInteger(value))throw new Error(`LoaF tar ${label} is outside the supported range.`);
  return value;
}

function readTarString(header,offset,length,label){
  const field=header.subarray(offset,offset+length),end=field.indexOf(0);
  try{return new TextDecoder('utf-8',{fatal:true}).decode(field.subarray(0,end<0?length:end));}
  catch{throw new Error(`LoaF tar ${label} is not valid UTF-8.`);}
}

async function gunzipBounded(bytes,maxOutputBytes){
  let reader;
  try{reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();}
  catch{throw new Error('LoaF payload is not a valid gzip stream.');}
  const chunks=[];let size=0;
  try{
    while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>maxOutputBytes){await reader.cancel();throw new Error('LoaF archive expands beyond the supported bundle limits.');}chunks.push(value);}
  }catch(error){if(error instanceof Error&&error.message.includes('supported bundle'))throw error;throw new Error('LoaF payload is not a valid gzip stream.');}
  return concat(...chunks);
}

export async function decodeLoafText(value){
  if(typeof value!=='string'||value.length>MAX_LOAF_TEXT_CHARS)throw new Error(`LoaF content must be a single-line archive within the ${MAX_LOAF_TEXT_CHARS}-character limit.`);
  const match=value.trim().match(/^SHA256\(-\)=([0-9a-f]{64}) ([0-9a-f]+)$/);
  if(!match||match[2].length%2)throw new Error('Expected one line: SHA256(-)=<64 lowercase hex> <even-length hex data>.');
  const payloadHex=match[2];
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(payloadHex)));
  const actual=[...digest].map(byte=>byte.toString(16).padStart(2,'0')).join('');
  if(actual!==match[1])throw new Error('LoaF SHA-256 checksum mismatch.');
  const compressed=new Uint8Array(payloadHex.length/2);
  for(let i=0;i<compressed.length;i++)compressed[i]=Number.parseInt(payloadHex.slice(i*2,i*2+2),16);
  const tar=await gunzipBounded(compressed,MAX_SOURCE_BYTES+MAX_LOAF_FILES*1024+2048);
  if(tar.length<1536||tar.length%512!==0)throw new Error('LoaF gzip data does not contain a valid USTAR archive.');
  const files=[],directories=[],seen=new Set();let offset=0,total=0,terminated=false;
  while(offset+512<=tar.length){
    const header=tar.subarray(offset,offset+512);
    if(header.every(byte=>byte===0)){
      if(offset+1024>tar.length||tar.subarray(offset,offset+1024).some(byte=>byte!==0)||tar.subarray(offset+1024).some(byte=>byte!==0))throw new Error('LoaF archive has invalid end markers or trailing data.');
      terminated=true;break;
    }
    const magic=readTarString(header,257,6,'magic'),posixUstar=magic==='ustar';
    if(!posixUstar&&magic!=='ustar ')throw new Error('LoaF archive does not contain a supported USTAR/GNU tar header.');
    const checksum=readTarOctal(header,148,8,'checksum');let headerSum=0;
    for(let i=0;i<header.length;i++)headerSum+=i>=148&&i<156?32:header[i];
    if(checksum!==headerSum)throw new Error('LoaF tar header checksum mismatch.');
    const name=readTarString(header,0,100,'name'),prefix=posixUstar?readTarString(header,345,155,'prefix'):'';
    const type=header[156],rawPath=prefix?`${prefix}/${name}`:name;
    const path=safeArchivePath(type===53?rawPath.replace(/\/$/,''):rawPath);
    if(seen.size>=MAX_LOAF_FILES)throw new Error(`LoaF archive exceeds the ${MAX_LOAF_FILES}-entry limit.`);
    if(seen.has(path))throw new Error(`LoaF archive contains duplicate path: ${path}`);
    seen.add(path);
    const size=readTarOctal(header,124,12,'size');
    if(type!==0&&type!==48&&type!==53)throw new Error('LoaF archive contains an unsupported link, extension, or special tar entry.');
    if(type===53&&size!==0)throw new Error('LoaF directory entry unexpectedly contains file data.');
    if(type!==53){
      if(files.length>=MAX_LOAF_FILES)throw new Error(`LoaF archive exceeds the ${MAX_LOAF_FILES}-file limit.`);
      total+=size;if(total>MAX_SOURCE_BYTES)throw new Error(`LoaF archive exceeds the ${MAX_SOURCE_BYTES}-byte total source limit.`);
    }
    const dataStart=offset+512,dataEnd=dataStart+size,next=dataStart+Math.ceil(size/512)*512;
    if(dataEnd>tar.length||next>tar.length)throw new Error('LoaF tar entry is truncated.');
    if(type===53)directories.push(path);
    else{
      const bytes=tar.slice(dataStart,dataEnd),fileDigest=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
      files.push({path,bytes,sourceBytes:size,sha256:[...fileDigest].map(byte=>byte.toString(16).padStart(2,'0')).join(''),mimeType:'application/octet-stream'});
    }
    offset=next;
  }
  if(!terminated)throw new Error('LoaF archive is missing its two-block end marker.');
  if(files.length===0)throw new Error('LoaF archive contains no regular files.');
  const filePaths=new Set(files.map(file=>file.path));
  for(const path of [...files.map(file=>file.path),...directories]){const parts=path.split('/');for(let i=1;i<parts.length;i++)if(filePaths.has(parts.slice(0,i).join('/')))throw new Error('LoaF archive contains a file used as a parent directory.');}
  const archiveBytes=compressed;
  return {files,directories,sourceBytes:total,archiveEntries:files.length+directories.length,checksumValid:true,archiveBytes,archiveMimeType:'application/gzip',format:'LoaF',...(files.length===1?{filename:files[0].path,bytes:files[0].bytes,sha256:files[0].sha256,mimeType:'application/octet-stream'}: {})};
}

export async function inspectBase64File(input,{filename='media.bin',format='auto'}={}){
  const bytes=toBytes(input);const detected=bytes.length>=8&&PNG_SIGNATURE.every((x,i)=>bytes[i]===x)?'png':bytes[0]===0x47&&bytes[1]===0x49&&bytes[2]===0x46?'gif':'binary';
  const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));const sha256=[...hash].map(x=>x.toString(16).padStart(2,'0')).join('');
  return {filename:String(filename).slice(0,120),bytes:bytes.length,detectedFormat:detected,requestedFormat:format,sha256,base64RoundTripExact:true};
}

const GPTGIF_FONT=[
 [0x00,0x3c,0x66,0x6e,0x76,0x66,0x3c,0x00],[0x00,0x18,0x38,0x18,0x18,0x18,0x3c,0x00],
 [0x00,0x3c,0x66,0x0c,0x18,0x30,0x7e,0x00],[0x00,0x3c,0x66,0x1c,0x06,0x66,0x3c,0x00],
 [0x00,0x0c,0x1c,0x2c,0x4c,0x7e,0x0c,0x00],[0x00,0x7e,0x60,0x7c,0x06,0x66,0x3c,0x00],
 [0x00,0x3c,0x60,0x7c,0x66,0x66,0x3c,0x00],[0x00,0x7e,0x06,0x0c,0x18,0x30,0x30,0x00],
 [0x00,0x3c,0x66,0x3c,0x66,0x66,0x3c,0x00],[0x00,0x3c,0x66,0x66,0x3e,0x06,0x3c,0x00],
 [0x00,0x3c,0x06,0x3e,0x66,0x66,0x3e,0x00],[0x00,0x60,0x60,0x7c,0x66,0x66,0x7c,0x00],
 [0x00,0x3c,0x60,0x60,0x60,0x60,0x3c,0x00],[0x00,0x06,0x06,0x3e,0x66,0x66,0x3e,0x00],
 [0x00,0x3c,0x66,0x7e,0x60,0x60,0x3c,0x00],[0x00,0x1c,0x30,0x30,0x7c,0x30,0x30,0x00]
];

export async function encodeGptgifBase64(input){
  if(typeof input!=='string'||input.length>12_000)throw new Error('gptgif currently accepts up to 8 KiB of source bytes.');
  const source=toBytes(input);if(source.length>8192)throw new Error('gptgif currently accepts up to 8 KiB of source bytes.');
  const hex=[...source].map(x=>x.toString(16).padStart(2,'0')).join('');const width=640,height=480,cols=80,rows=60,capacity=4800;
  const palette=Array.from({length:256},(_,i)=>i===0?[0,0,0]:[i<128?i*2:255,i<128?255-i*2:(i-128)*2,255-i]);
  const gif=GIFEncoder();
  for(let frame=0;frame<Math.max(1,Math.ceil(hex.length/capacity));frame++){
    const raster=new Uint8Array(width*height);const chunkText=hex.slice(frame*capacity,(frame+1)*capacity);
    for(let pos=0;pos<chunkText.length;pos++){
      const nibble=parseInt(chunkText[pos],16),x0=(pos%cols)*8,y0=Math.floor(pos/cols)*8,rowsBits=GPTGIF_FONT[nibble];
      for(let dy=0;dy<8;dy++)for(let dx=0;dx<8;dx++)if(rowsBits[dy]&(1<<(7-dx)))raster[(y0+dy)*width+x0+dx]=32+((frame+dy+dx)%223);
    }
    gif.writeFrame(raster,width,height,{...(frame===0?{palette}:{}),delay:300,repeat:0,dispose:1});
  }
  gif.finish();const bytes=gif.bytes();
  return {bytes,mimeType:'image/gif',width,height,frames:Math.max(1,Math.ceil(hex.length/capacity)),sourceBytes:source.length,referenceCompatibleVisualEncoding:true};
}

export async function decodeGptgifBase64(input){
  if(typeof input!=='string'||input.length>MAX_GPTGIF_FILE_BYTES*4/3||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input))throw new Error('GIF must be valid base64 within the 1.8 MB encoded-file limit.');
  const raw=atob(input);if(raw.length<13||raw.length>MAX_GPTGIF_FILE_BYTES)throw new Error('GIF must be between 13 bytes and 1.8 MB.');
  const bytes=Uint8Array.from(raw,value=>value.charCodeAt(0));
  let parsed;try{parsed=parseGIF(bytes.buffer);}catch{throw new Error('GIF structure is invalid or truncated.');}
  if(parsed.lsd?.width!==640||parsed.lsd?.height!==480)throw new Error('Only 640×480 gptgif frames are supported.');
  const imageFrames=(parsed.frames||[]).filter(frame=>frame.image);
  if(imageFrames.length<1||imageFrames.length>4)throw new Error('gptgif must contain 1 to 4 image frames (up to 8 KiB of source data).');
  for(const frame of imageFrames){const d=frame.image.descriptor;if(d.left!==0||d.top!==0||d.width!==640||d.height!==480)throw new Error('Every gptgif frame must cover the full 640×480 canvas.');}
  let frames;try{frames=decompressFrames(parsed,false);}catch{throw new Error('GIF image data could not be decompressed.');}
  const nibbles=[];let ended=false;
  for(let frameIndex=0;frameIndex<frames.length;frameIndex++){
    const frame=frames[frameIndex],colorTable=frame.colorTable||[];
    if(!frame.pixels||frame.pixels.length!==640*480)throw new Error('GIF frame pixel data does not match its declared dimensions.');
    let frameEnded=false;
    for(let pos=0;pos<4800;pos++){
      const x0=(pos%80)*8,y0=Math.floor(pos/80)*8,observed=[];let ink=0;
      for(let dy=0;dy<8;dy++){
        let bits=0;
        for(let dx=0;dx<8;dx++){
          const index=frame.pixels[(y0+dy)*640+x0+dx],color=colorTable[index]||[0,0,0];
          if(index!==frame.transparentIndex&&(color[0]!==0||color[1]!==0||color[2]!==0)){bits|=1<<(7-dx);ink++;}
        }
        observed.push(bits);
      }
      let match=-1;
      if(ink){for(let nibble=0;nibble<16;nibble++)if(GPTGIF_FONT[nibble].every((row,dy)=>row===observed[dy])){match=nibble;break;}}
      if(match>=0){if(frameEnded||ended)throw new Error('GIF contains visible glyphs after padding; exact decoding stopped.');nibbles.push(match.toString(16));}
      else if(!ink){frameEnded=true;ended=true;}
      else throw new Error(`Frame ${frameIndex+1}, glyph ${pos+1} does not exactly match the gptgif font; the image may have been resized or altered.`);
    }
    if(frameEnded&&frameIndex<frames.length-1)throw new Error('A padded frame appears before the final frame; frame sequence is incomplete.');
  }
  const hex=nibbles.join('');if(hex.length%2)throw new Error('Decoded gptgif contains an incomplete byte.');
  const output=new Uint8Array(hex.length/2);for(let i=0;i<output.length;i++)output[i]=Number.parseInt(hex.slice(i*2,i*2+2),16);
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',output));
  return {bytes:output,mimeType:'application/octet-stream',sourceBytes:output.length,sha256:[...digest].map(value=>value.toString(16).padStart(2,'0')).join(''),frames:frames.length,exactGlyphMatch:true};
}

export async function encodeLoafVisualBase64(content,format){
  if(format!=='pngspeak'&&format!=='gptgif')throw new Error('format must be pngspeak or gptgif.');
  const archive=await decodeLoafText(content);
  const source=new TextEncoder().encode(content);
  const encoded=format==='pngspeak'
    ? await encodePngspeakBase64(bytesToBase64(source))
    : await encodeGptgifBase64(bytesToBase64(source));
  return {...encoded,archiveFiles:archive.archiveEntries,archiveSourceBytes:archive.sourceBytes,archiveTextBytes:source.length,archiveChecksumValid:archive.checksumValid,format,bytes:encoded.bytes};
}

export async function decodeLoafVisualBase64(input,format){
  if(format!=='pngspeak'&&format!=='gptgif')throw new Error('format must be pngspeak or gptgif.');
  const decoded=format==='pngspeak'
    ? await decodePngspeakBase64(input)
    : await decodeGptgifBase64(input);
  let content;
  try{content=new TextDecoder('utf-8',{fatal:true}).decode(decoded.bytes);}
  catch{throw new Error('Decoded image does not contain valid UTF-8 LoaF text.');}
  const archive=await decodeLoafText(content);
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',decoded.bytes));
  return {content,archiveFiles:archive.archiveEntries,archiveSourceBytes:archive.sourceBytes,archiveTextBytes:decoded.bytes.length,archiveChecksumValid:archive.checksumValid,format,sourceBytes:decoded.bytes.length,sha256:[...digest].map(value=>value.toString(16).padStart(2,'0')).join(''),width:decoded.width,height:decoded.height,frames:decoded.frames,exactGlyphMatch:decoded.exactGlyphMatch};
}

const VISUAL_SHARD_MAGIC=new TextEncoder().encode('LOAFVS1\n');
const VISUAL_SHARD_MAX=8;
const hexDigest=async bytes=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(value=>value.toString(16).padStart(2,'0')).join('');

function makeVisualShardPacket(header,payload){
  const meta=new TextEncoder().encode(JSON.stringify(header));
  if(meta.length>65535)throw new Error('Visual shard metadata is too large.');
  const packet=new Uint8Array(VISUAL_SHARD_MAGIC.length+2+meta.length+payload.length);
  packet.set(VISUAL_SHARD_MAGIC,0);packet[VISUAL_SHARD_MAGIC.length]=meta.length>>>8;packet[VISUAL_SHARD_MAGIC.length+1]=meta.length&255;
  packet.set(meta,VISUAL_SHARD_MAGIC.length+2);packet.set(payload,VISUAL_SHARD_MAGIC.length+2+meta.length);
  return packet;
}

function parseVisualShardPacket(packet,format){
  if(packet.length<VISUAL_SHARD_MAGIC.length+2||!VISUAL_SHARD_MAGIC.every((value,index)=>packet[index]===value))throw new Error('Image is not a LoaF visual shard.');
  const size=packet[VISUAL_SHARD_MAGIC.length]*256+packet[VISUAL_SHARD_MAGIC.length+1],start=VISUAL_SHARD_MAGIC.length+2,end=start+size;
  if(!size||end>packet.length)throw new Error('Visual shard metadata is truncated.');
  let header;try{header=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(packet.subarray(start,end)));}catch{throw new Error('Visual shard metadata is invalid.');}
  const payload=packet.subarray(end);
  if(header?.schema!=='loaf-visual-shard-v1'||header.format!==format||!Number.isInteger(header.index)||!Number.isInteger(header.total)||header.total<1||header.total>VISUAL_SHARD_MAX||header.index<0||header.index>=header.total||!Number.isInteger(header.byteLength)||header.byteLength!==payload.length||!/^[a-f0-9]{64}$/.test(header.bundleSha256||'')||!/^[a-f0-9]{64}$/.test(header.chunkSha256||''))throw new Error('Visual shard header is invalid or does not match the selected format.');
  return {header,payload};
}

export async function encodeLoafVisualShards(content,format){
  if(format!=='pngspeak'&&format!=='gptgif')throw new Error('format must be pngspeak or gptgif.');
  const archive=await decodeLoafText(content),source=new TextEncoder().encode(content),bundleSha256=await hexDigest(source);
  const chunkSize=format==='pngspeak'?250*1024:7600,total=Math.ceil(source.length/chunkSize);
  if(total>VISUAL_SHARD_MAX)throw new Error(`This ${format} archive needs ${total} shards; the limit is ${VISUAL_SHARD_MAX}. Use PNGSpeak for larger archives or reduce the archive size.`);
  const shards=[];
  for(let index=0;index<total;index++){
    const payload=source.slice(index*chunkSize,Math.min(source.length,(index+1)*chunkSize)),chunkSha256=await hexDigest(payload);
    const packet=makeVisualShardPacket({schema:'loaf-visual-shard-v1',format,index,total,bundleSha256,byteLength:payload.length,chunkSha256},payload);
    const encoded=format==='pngspeak'?await encodePngspeakBase64(bytesToBase64(packet)):await encodeGptgifBase64(bytesToBase64(packet));
    shards.push({index,total,format,mimeType:encoded.mimeType,width:encoded.width,height:encoded.height,frames:encoded.frames,shardBytes:packet.length,chunkBytes:payload.length,chunkSha256,dataBase64:bytesToBase64(encoded.bytes)});
  }
  return {format,total,chunkSize,sourceBytes:source.length,bundleSha256,archiveChecksumValid:archive.checksumValid,archiveFiles:archive.archiveEntries,archiveSourceBytes:archive.sourceBytes,shards};
}

export async function decodeLoafVisualShards(inputs,format){
  if(format!=='pngspeak'&&format!=='gptgif')throw new Error('format must be pngspeak or gptgif.');
  if(!Array.isArray(inputs)||inputs.length<1||inputs.length>VISUAL_SHARD_MAX)throw new Error(`Provide 1 to ${VISUAL_SHARD_MAX} visual shards.`);
  const decoded=[];
  for(const input of inputs){
    const carrier=format==='pngspeak'?await decodePngspeakBase64(input.dataBase64):await decodeGptgifBase64(input.dataBase64);
    decoded.push(parseVisualShardPacket(carrier.bytes,format));
  }
  const {total,bundleSha256}=decoded[0].header;
  if(inputs.length!==total||decoded.some(({header})=>header.total!==total||header.bundleSha256!==bundleSha256))throw new Error('Visual shard set is incomplete or mixes different LoaF archives.');
  decoded.sort((a,b)=>a.header.index-b.header.index);
  if(decoded.some(({header},index)=>header.index!==index))throw new Error('Visual shard set has a duplicate or missing index.');
  for(const {header,payload} of decoded)if(await hexDigest(payload)!==header.chunkSha256)throw new Error(`Visual shard ${header.index+1} checksum mismatch.`);
  const length=decoded.reduce((sum,item)=>sum+item.payload.length,0),bytes=new Uint8Array(length);let offset=0;
  for(const item of decoded){bytes.set(item.payload,offset);offset+=item.payload.length;}
  if(await hexDigest(bytes)!==bundleSha256)throw new Error('Reassembled LoaF text checksum mismatch.');
  let content;try{content=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw new Error('Reassembled visual shards do not contain valid UTF-8 LoaF text.');}
  const archive=await decodeLoafText(content);
  return {content,format,total,sourceBytes:length,bundleSha256,archiveChecksumValid:archive.checksumValid,archiveFiles:archive.archiveEntries,archiveSourceBytes:archive.sourceBytes,shardIndexes:decoded.map(item=>item.header.index)};
}

export const FILE_LIMITS={maxSourceBytes:MAX_SOURCE_BYTES,maxBase64Characters:MAX_BASE64_CHARS,maxGptgifSourceBytes:8192,maxGptgifFileBytes:MAX_GPTGIF_FILE_BYTES,maxLoafFiles:MAX_LOAF_FILES,maxLoafTextCharacters:MAX_LOAF_TEXT_CHARS,maxLoafVisualShards:VISUAL_SHARD_MAX};
